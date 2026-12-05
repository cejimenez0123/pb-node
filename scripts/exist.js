// const prisma = require("../db");

// async function main() {
// prisma.story.updateMany(
//   { version: { $exists: false } },
//   { $set: { version: 0 } }
// );

// prisma.story.updateMany(
//   { visibilityVersion: { $exists: false } },
//   { $set: { visibilityVersion: 0 } }
// );
// }
// main().catch(console.error).finally(() => prisma.$disconnect());