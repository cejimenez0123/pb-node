
const cron = require("node-cron");
const prisma = require("../db");

const notifyUser = require("../utils/notifyUser");
const Paths = require("../utils/Paths");

const THREE_HOURS = 3 * 60 * 60 * 1000;
const TWENTY_DAYS = 20 * 24 * 60 * 60 * 1000;
const CLAIM_TIMEOUT = 15 * 60 * 1000;

async function notifyPublicStories() {
  const now = new Date();

  const eligibleStories = await prisma.story.findMany({
    where: {
      isPrivate: false,
      status: { not: "published" },
      lastPublicUpdatedAt: {
        lte: new Date(now.getTime() - THREE_HOURS),
      },
      publicNotificationSentAt: null,
      OR: [
        { publicNotificationClaimedAt: null },
        {
          publicNotificationClaimedAt: {
            lt: new Date(now.getTime() - CLAIM_TIMEOUT),
          },
        },
      ],
    },
    select: {
      id: true,
      title: true,
    },
    take: 50,
  });

  if (!eligibleStories.length) return;

  const profiles = await prisma.profile.findMany({
    select: { id: true },
  });

  for (const story of eligibleStories) {
    try {
      // Atomic claim prevents overlapping cron executions.
      const claimed = await prisma.story.updateMany({
        where: {
          id: story.id,
          isPrivate: false,
          publicNotificationSentAt: null,
          lastPublicUpdatedAt: {
            lte: new Date(Date.now() - THREE_HOURS),
          },
          OR: [
            { publicNotificationClaimedAt: null },
            {
              publicNotificationClaimedAt: {
                lt: new Date(Date.now() - CLAIM_TIMEOUT),
              },
            },
          ],
        },
        data: {
          publicNotificationClaimedAt: new Date(),
        },
      });

      if (!claimed.count) continue;

      try {
        await Promise.all(
          profiles.map((profile) =>
            notifyUser({
              profileId: profile.id,
              type: "story_published",
              title: "New work on Plumbum",
              body: `${story.title || "A new piece"} is now available to read.`,
              entityId: story.id,
              route: Paths.page.createRoute(story.id),
            })
          )
        );

        await prisma.story.update({
          where: { id: story.id },
          data: {
            publicNotificationSentAt: new Date(),
            publicNotificationClaimedAt: null,
          },
        });

        console.log(
          `[story-publication] Notified ${profiles.length} profiles for ${story.id}`
        );

      } catch (error) {
        console.error(
          `[story-publication] Notification failed for ${story.id}:`,
          error
        );

        // Release claim so a later execution can retry.
        await prisma.story.updateMany({
          where: {
            id: story.id,
            publicNotificationSentAt: null,
          },
          data: {
            publicNotificationClaimedAt: null,
          },
        });
      }

    } catch (error) {
      console.error(
        `[story-publication] Error processing story ${story.id}:`,
        error
      );
    }
  }
}


async function publishFinishedStories() {
  const now = new Date();
  const deadline = new Date(now.getTime() - TWENTY_DAYS);

  const result = await prisma.story.updateMany({
    where: {
      status: "finished",
      finishedAt: {
        lte: deadline,
      },
    },
    data: {
      status: "published",
      version: {
        increment: 1,
      },
      updated: now,
    },
  });

  if (result.count) {
    console.log(
      `[story-publication] Automatically published ${result.count} finished stories`
    );
  }
}


async function runStoryPublicationJobs() {
  await notifyPublicStories();
  await publishFinishedStories();
}

function registerStoryPublicationCron() {
  // cron.schedule(
  //   "* * * * *",
  //   () => {
  //     runStoryPublicationJobs().catch((error) => {
  //       console.error("[story-publication] Cron failed:", error);
  //     });
  //   },
  //   {
  //     timezone: "America/New_York",
  //   }
  // );

  console.log(
    "[story-publication] Registered: every 5 minutes"
  );
}

module.exports = {
  registerStoryPublicationCron,
  runStoryPublicationJobs,
  notifyPublicStories,
  publishFinishedStories,
};
