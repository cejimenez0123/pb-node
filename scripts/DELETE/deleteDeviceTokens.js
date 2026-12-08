
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();


// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

async function main(params) {
await prisma.deviceToken.deleteMany()
}

main().catch((error) => {
  console.error("\nDELETE deletion failed:", error);
  process.exitCode = 1;
});
