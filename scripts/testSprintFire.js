
require('dotenv').config({ path: '../.env' });

const prisma = require('../db');
const sendNotification = require('../utils/sendNotifications.js');
const Paths = require('../utils/Paths');
const { SPRINT_SLOTS, getTodaysPrompt } = require('../cron/sprint.js');

const TEST_EMAILS = ['solemilio.decibao@gmail.com'];
const SLOT_ID = 'morning';

async function main() {
  const slot = SPRINT_SLOTS[SLOT_ID];

  if (!slot) {
    throw new Error(`Unknown sprint slot: ${SLOT_ID}`);
  }

  const [testProfiles, prompt] = await Promise.all([
    prisma.profile.findMany({
      where: {
        user: {
          email: { in: TEST_EMAILS },
        },
      },
      select: {
        id: true,
        user: {
          select: { email: true },
        },
      },
    }),
    getTodaysPrompt(SLOT_ID),
  ]);

  if (!testProfiles.length) {
    console.log('No test profiles found.');
    return;
  }

  const body =
    prompt?.teaser ?? "Open Plumbum for today's writing prompt.";

  const route = prompt?.id
    ? Paths.page.createRoute(prompt.id)
    : Paths.notifications;

  console.log(`Testing ${slot.label} notification`);
  console.log(`Prompt: ${prompt?.id ?? 'No prompt found'}`);
  console.log(`Recipients: ${testProfiles.length}`);

  await Promise.all(
    testProfiles.map(async (profile) => {
      try {
        await sendNotification(
          profile.id,
          `[TEST] ${slot.label}`,
          body,
          {
            route,
            type: 'writing_sprint',
            slotId: SLOT_ID,
            promptId: prompt?.id ?? '',
          }
        );

        console.log(`Sent successfully: ${profile.user.email}`);
      } catch (err) {
        console.error(`Failed: ${profile.user.email}`, err);
      }
    })
  );
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
