
const prisma = require("../db");
const admin = require("../google/firebaseAdmin");

async function sendNotification(profileId, title, body, data = {}) {
  const tokens = await prisma.deviceToken.findMany({
    where: { profileId },
    select: { id: true, token: true },
  });

  if (!tokens.length) {
    console.warn(`[Push] No device tokens for profile: ${profileId}`);

    return {
      success: false,
      reason: "no_device_tokens",
      successCount: 0,
      failureCount: 0,
    };
  }

  const message = {
    notification: {
      title,
      body,
    },
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key,
        String(value ?? ""),
      ])
    ),
    tokens: tokens.map(({ token }) => token),
  };

  console.log(`[Push] Sending to ${tokens.length} device(s)`);
  console.log(`[Push] Title: ${title}`);
  console.log(`[Push] Data:`, message.data);

  const response = await admin
    .messaging()
    .sendEachForMulticast(message);

  const results = response.responses.map((result, index) => ({
    tokenId: tokens[index].id,
    success: result.success,
    messageId: result.messageId ?? null,
    error: result.error
      ? {
          code: result.error.code,
          message: result.error.message,
        }
      : null,
  }));

  // Remove permanently invalid tokens.
  const invalidTokenIds = results
    .filter(({ error }) =>
      [
        "messaging/registration-token-not-registered",
        "messaging/invalid-registration-token",
      ].includes(error?.code)
    )
    .map(({ tokenId }) => tokenId);

  if (invalidTokenIds.length) {
    await prisma.deviceToken.deleteMany({
      where: {
        id: { in: invalidTokenIds },
      },
    });

    console.log(`[Push] Removed ${invalidTokenIds.length} invalid token(s)`);
  }

  console.log("[Push] Results:", {
    total: tokens.length,
    successful: response.successCount,
    failed: response.failureCount,
  });

  results
    .filter(({ success }) => !success)
    .forEach(({ tokenId, error }) => {
      console.error(`[Push] Failed token ${tokenId}:`, error);
    });

  return {
    success: response.successCount > 0,
    successCount: response.successCount,
    failureCount: response.failureCount,
    results,
  };
}

module.exports = sendNotification;

// const prisma = require("../db");
// const admin = require("../google/firebaseAdmin");

// async function sendNotification(profileId, title, body, data = {}) {
//   const tokens = await prisma.deviceToken.findMany({
//     where: { profileId },
//     select: { id: true, token: true },
//   });

//   if (!tokens.length) return;

//   const message = {
//     notification: {
//       title: `${title}: `,
//       body,
//     },
//     data: Object.fromEntries(
//       Object.entries(data).map(([key, value]) => [
//         key,
//         String(value ?? ""),
//       ])
//     ),
//     tokens: tokens.map((item) => item.token),
//   };

//   const response = await admin.messaging().sendEachForMulticast(message);

//   const invalidTokenIds = response.responses
//     .map((result, index) => ({
//       result,
//       token: tokens[index],
//     }))
//     .filter(({ result }) => {
//       return (
//         !result.success &&
//         [
//           "messaging/registration-token-not-registered",
//           "messaging/invalid-registration-token",
//         ].includes(result.error?.code)
//       );
//     })
//     .map(({ token }) => token.id);

//   if (invalidTokenIds.length) {
//     await prisma.deviceToken.deleteMany({
//       where: {
//         id: { in: invalidTokenIds },
//       },
//     });
//   }

//   console.log("Sent notifications:", response.successCount);
// }

// module.exports = sendNotification;
