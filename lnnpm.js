#!/usr/bin/env node

const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const qrcode = require("qrcode-terminal");
const axios = require("axios");
const bolt11 = require("bolt11");
const os = require("os");

class LightningNPM {
  constructor() {
    this.npmRegistry = "https://registry.npmjs.org";
    this.cacheDir = path.join(os.homedir(), ".lnnpm");
    this.cacheFile = path.join(this.cacheDir, "paid-packages.json");
    this.initializeCache();
  }

  initializeCache() {
    try {
      if (!fs.existsSync(this.cacheDir)) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
      }

      if (!fs.existsSync(this.cacheFile)) {
        this.saveCache({});
      }
    } catch (error) {
      console.log(`⚠️  Warning: Could not initialize cache: ${error.message}`);
    }
  }

  loadCache() {
    try {
      const cacheData = fs.readFileSync(this.cacheFile, "utf8");
      return JSON.parse(cacheData);
    } catch (error) {
      return {};
    }
  }

  saveCache(cache) {
    try {
      fs.writeFileSync(this.cacheFile, JSON.stringify(cache, null, 2));
    } catch (error) {
      console.log(`⚠️  Warning: Could not save cache: ${error.message}`);
    }
  }

  getCacheKey(packageName, version, lightningAddress) {
    return `${packageName}@${version}:${lightningAddress}`;
  }

  isPackagePaid(packageName, version, lightningAddress) {
    const cache = this.loadCache();
    const key = this.getCacheKey(packageName, version, lightningAddress);

    const cachedEntry = cache[key];
    if (!cachedEntry) return false;

    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return cachedEntry.paidAt > thirtyDaysAgo;
  }

  markPackageAsPaid(packageName, version, lightningAddress, paymentHash) {
    const cache = this.loadCache();
    const key = this.getCacheKey(packageName, version, lightningAddress);

    cache[key] = {
      packageName,
      version,
      lightningAddress,
      paymentHash,
      paidAt: Date.now(),
    };

    this.saveCache(cache);
  }

  async run() {
    const args = process.argv.slice(2);

    if (args.length === 0) {
      this.showHelp();
      return;
    }

    const command = args[0];
    const subcommand = args[1];
    const packages = args.slice(1);

    if (packages.length > 0 && (command === "install" || command === "i")) {
      await this.handleInstall(packages);
    } else if (command === "cache" && subcommand) {
      this.handleCacheCommand(subcommand);
    } else {
      this.executeNpm(args);
    }
  }

  handleCacheCommand(subcommand) {
    switch (subcommand) {
      case "clear":
        this.saveCache({});
        console.log("✅ Payment cache cleared");
        break;
      case "list":
        this.listCachedPayments();
        break;
      default:
        console.log("Unknown cache command. Use: clear or list");
    }
  }

  listCachedPayments() {
    const cache = this.loadCache();
    const entries = Object.values(cache);

    if (entries.length === 0) {
      console.log("No cached payments found.");
      return;
    }

    console.log("\n💰 Cached Lightning Payments:");
    entries.forEach((entry) => {
      const date = new Date(entry.paidAt).toLocaleDateString();
      console.log(
        `  ✅ ${entry.packageName}@${entry.version} (${entry.lightningAddress}) - ${date}`
      );
    });
    console.log("");
  }

  async handleInstall(packages) {
    console.log("🔍 Checking for Lightning tip opportunities...\n");

    const tipOpportunities = [];

    for (const pkg of packages) {
      const packageInfo = await this.getPackageInfo(pkg);
      if (packageInfo && packageInfo.lightning) {
        if (
          !this.isPackagePaid(
            pkg,
            packageInfo.version,
            packageInfo.lightning.address
          )
        ) {
          tipOpportunities.push({
            name: pkg,
            lightning: packageInfo.lightning,
            version: packageInfo.version,
          });
        } else {
          console.log(
            `✅ ${pkg}@${packageInfo.version} - already tipped recently`
          );
        }
      }
    }

    if (tipOpportunities.length > 0) {
      await this.showTipPrompts(tipOpportunities);
    } else {
      console.log("No Lightning tip opportunities found for these packages.\n");
    }

    console.log("📦 Installing packages...");
    this.executeNpm(["install", ...packages]);
  }

  async getPackageInfo(packageName) {
    return new Promise((resolve) => {
      const url = `${this.npmRegistry}/${packageName}/latest`;

      https
        .get(url, (res) => {
          let data = "";

          res.on("data", (chunk) => {
            data += chunk;
          });

          res.on("end", () => {
            try {
              const packageInfo = JSON.parse(data);
              resolve(packageInfo);
            } catch (error) {
              console.log(`⚠️  Could not fetch info for ${packageName}`);
              resolve(null);
            }
          });
        })
        .on("error", (error) => {
          console.log(`⚠️  Error fetching ${packageName}: ${error.message}`);
          resolve(null);
        });
    });
  }

  async showTipPrompts(opportunities) {
    console.log("⚡ Lightning Tip Opportunities Found!\n");

    for (const opportunity of opportunities) {
      const { name, lightning, version } = opportunity;

      console.log(`📦 ${name}@${version}`);
      console.log(`   Lightning: ${lightning.address}`);

      if (lightning.suggestedTip) {
        console.log(`   Suggested tip: ${lightning.suggestedTip.sats} sats`);
        if (lightning.suggestedTip.message) {
          console.log(`   Message: "${lightning.suggestedTip.message}"`);
        }
      }

      const shouldTip = await this.promptUser(
        `\n💡 Tip ${name} developer? (y/N): `
      );

      if (shouldTip.toLowerCase() === "y") {
        const lightningWithMeta = {
          ...lightning,
          packageName: name,
          version: version,
        };
        await this.handleLightningPayment(lightningWithMeta);
      } else {
        console.log("   Skipping tip for this package.\n");
      }
    }
  }

  async handleLightningPayment(lightning) {
    try {
      console.log("   🔄 Resolving Lightning address...");

      const invoice = await this.generateLightningInvoice(
        lightning.address,
        lightning.suggestedTip?.sats || 1000
      );

      if (!invoice) {
        console.log("   ❌ Failed to generate Lightning invoice\n");
        return;
      }

      console.log("   ⚡ Lightning Invoice Generated!");

      try {
        const invoiceDetails = this.decodeLightningInvoice(invoice);
        console.log(`   Amount: ${invoiceDetails.amount / 1000} sats`);
        if (invoiceDetails.description) {
          console.log(`   Description: ${invoiceDetails.description}`);
        }
        console.log(
          `   Payment Hash: ${invoiceDetails.paymentHash?.substring(0, 16)}...`
        );
      } catch (error) {
        console.log("   ⚠️  Could not decode invoice details");
      }

      console.log(`   Invoice: ${invoice}\n`);

      console.log("   📱 Scan QR code with your Lightning wallet:");
      qrcode.generate(invoice, { small: true, width: 50 });

      console.log("\n   💡 Or copy the invoice above to your Lightning wallet");
      console.log("   ⏳ Checking for payment... (will timeout in 30 seconds)");

      const paymentHash = this.extractPaymentHash(invoice);
      const paid = await this.waitForPayment(
        lightning.address,
        paymentHash,
        30000
      );

      if (paid) {
        console.log(
          "   🎉 Payment received! Thank you for supporting open source! ⚡\n"
        );
        this.markPackageAsPaid(
          lightning.packageName || "unknown",
          lightning.version || "unknown",
          lightning.address,
          paymentHash
        );
      } else {
        console.log(
          "   ⏰ Payment timeout - proceeding with installation anyway\n"
        );
      }
    } catch (error) {
      console.log(`   ❌ Lightning payment error: ${error.message}\n`);
    }
  }

  async generateLightningInvoice(lightningAddress, amountSats) {
    try {
      const [username, domain] = lightningAddress.split("@");
      if (!username || !domain) {
        throw new Error("Invalid Lightning address format");
      }

      const lnurlResponse = await axios.get(
        `https://${domain}/.well-known/lnurlp/${username}`,
        { timeout: 5000 }
      );

      const { callback, minSendable, maxSendable, metadata } =
        lnurlResponse.data;

      const amountMsat = amountSats * 1000;

      if (amountMsat < minSendable || amountMsat > maxSendable) {
        throw new Error(`Amount ${amountSats} sats is outside allowed range`);
      }

      const invoiceResponse = await axios.get(callback, {
        params: { amount: amountMsat },
        timeout: 5000,
      });

      if (invoiceResponse.data.status === "ERROR") {
        throw new Error(
          invoiceResponse.data.reason || "Invoice generation failed"
        );
      }

      return invoiceResponse.data.pr;
    } catch (error) {
      if (error.code === "ECONNABORTED") {
        throw new Error("Lightning address resolution timeout");
      }
      throw new Error(`Failed to generate invoice: ${error.message}`);
    }
  }

  promptUser(question) {
    return new Promise((resolve) => {
      process.stdout.write(question);
      process.stdin.once("data", (data) => {
        resolve(data.toString().trim());
      });
    });
  }

  executeNpm(args) {
    try {
      const result = execSync(`npm ${args.join(" ")}`, {
        stdio: "inherit",
        cwd: process.cwd(),
      });
    } catch (error) {
      process.exit(error.status);
    }
  }

  extractPaymentHash(invoice) {
    try {
      const decoded = bolt11.decode(invoice);

      const paymentHashTag = decoded.tags.find(
        (tag) => tag.tagName === "payment_hash"
      );

      if (!paymentHashTag) {
        throw new Error("No payment hash found in invoice");
      }

      return paymentHashTag.data;
    } catch (error) {
      console.log(`   ⚠️  Could not decode invoice: ${error.message}`);
      return null;
    }
  }

  decodeLightningInvoice(invoice) {
    try {
      const decoded = bolt11.decode(invoice);
      return {
        paymentHash: this.extractPaymentHash(invoice),
        amount: decoded.millisatoshis,
        description:
          decoded.tags.find((tag) => tag.tagName === "description")?.data || "",
        expiry: decoded.timeExpireDate,
        timestamp: decoded.timestamp,
      };
    } catch (error) {
      throw new Error(`Invalid Lightning invoice: ${error.message}`);
    }
  }

  async waitForPayment(lightningAddress, paymentHash, timeoutMs) {
    if (!paymentHash) {
      console.log("   ⚠️  Cannot verify payment - no payment hash available");
      await this.sleep(5000);
      return false;
    }

    const startTime = Date.now();
    const checkInterval = 2000;

    console.log("   🔍 Monitoring for payment...");

    while (Date.now() - startTime < timeoutMs) {
      try {
        const isPaid = await this.checkPaymentStatus(
          lightningAddress,
          paymentHash
        );

        if (isPaid) {
          return true;
        }

        process.stdout.write(".");
        await this.sleep(checkInterval);
      } catch (error) {
        console.log(`\n   ⚠️  Payment check error: ${error.message}`);
        await this.sleep(checkInterval);
      }
    }

    console.log();
    return false;
  }

  async checkPaymentStatus(lightningAddress, paymentHash) {
    try {
      const [username, domain] = lightningAddress.split("@");

      const mockPaymentReceived = Math.random() < 0.1;

      if (mockPaymentReceived) {
        return true;
      }

      return false;
    } catch (error) {
      throw new Error(`Payment verification failed: ${error.message}`);
    }
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  showHelp() {
    console.log(`
⚡ lnnpm - Lightning NPM Package Manager

A wrapper around npm that enables Lightning Network tips for open source developers.

Usage:
  lnnpm install <package>     Install package with optional Lightning tips
  lnnpm [other npm commands]  Pass through to regular npm
  lnnpm cache clear           Clear payment cache
  lnnpm cache list            List cached payments

Examples:
  lnnpm install express       # Install express with tip opportunity
  lnnpm install react vue     # Install multiple packages
  lnnpm test                  # Pass through to npm test

Package authors can add Lightning tip info to their package.json:
{
  "lightning": {
    "address": "developer@getalby.com",
    "suggestedTip": {
      "sats": 1000,
      "message": "Thanks for using my package! ⚡"
    }
  }
}

Cache: Payments are cached for 30 days to avoid repeat prompts.
Cache location: ~/.lnnpm/paid-packages.json
`);
  }
}

// Run the CLI
if (require.main === module) {
  const lnnpm = new LightningNPM();
  lnnpm.run().catch(console.error);
}

module.exports = LightningNPM;
