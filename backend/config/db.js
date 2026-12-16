const mongoose = require("mongoose");

let isConnected = false;

mongoose.set("strictQuery", true);

const connectDB = async () => {
  try {
    if (isConnected) {
      return;
    }

    const uri = process.env.MONGO_URI?.trim();

    // Optional DNS override for machines whose resolver cannot answer SRV
    // lookups (e.g. Node on Windows falling back to 127.0.0.1). Leave
    // DNS_SERVERS unset in production.
    const dnsServers = process.env.DNS_SERVERS?.split(",").map((s) => s.trim()).filter(Boolean);
    if (dnsServers?.length) {
      require("dns").setServers(dnsServers);
    }

    if (!uri) {
      throw new Error("MONGO_URI is missing in .env");
    }

    const connection = await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 45000,
      maxPoolSize: 25,
    });

    isConnected = connection.connections[0].readyState === 1;

    console.log("✅ MongoDB Connected");
  } catch (error) {
    console.error("❌ MongoDB Connection Error:", error.message);
    if (process.env.VERCEL) {
      throw error;
    } else {
      process.exit(1);
    }
  }
};

module.exports = connectDB;