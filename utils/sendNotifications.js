
const prisma = require("../db");
const admin = require("../google/firebaseAdmin");

async function sendNotification(profileId, title, body, data = {}) {
  const tokens = await prisma.deviceToken.findMany({
    where: { profileId },
    select: { id: true, token: true },
  });

  if (!tokens.length) return;

  const message = {
    notification: {
      title: `${title}: `,
      body,
    },
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key,
        String(value ?? ""),
      ])
    ),
    tokens: tokens.map((item) => item.token),
  };

  const response = await admin.messaging().sendEachForMulticast(message);

  const invalidTokenIds = response.responses
    .map((result, index) => ({
      result,
      token: tokens[index],
    }))
    .filter(({ result }) => {
      return (
        !result.success &&
        [
          "messaging/registration-token-not-registered",
          "messaging/invalid-registration-token",
        ].includes(result.error?.code)
      );
    })
    .map(({ token }) => token.id);

  if (invalidTokenIds.length) {
    await prisma.deviceToken.deleteMany({
      where: {
        id: { in: invalidTokenIds },
      },
    });
  }

  console.log("Sent notifications:", response.successCount);
}

module.exports = sendNotification;
