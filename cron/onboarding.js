
const cron = require("node-cron");
const prisma = require("../db");
const admin = require("../google/firebaseAdmin");

const TIMEZONE = "America/New_York";

const ONBOARDING_SLOTS = {
  MORNING: {
    cron: "0 9 * * *",
    time: "9:00 AM",
  },
  MIDDAY: {
    cron: "30 11 * * *",
    time: "11:30 AM",
  },
  AFTERNOON: {
    cron: "0 16 * * *",
    time: "4:00 PM",
  },
};

const runningSlots = new Set();

function getEasternDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

function wasNotifiedToday(lastNotifiedAt) {
  if (!lastNotifiedAt) return false;

  return (
    getEasternDate(new Date(lastNotifiedAt)) ===
    getEasternDate()
  );
}

function getReminder(device) {
  // A device with a profile is no longer in onboarding.
  if (device.profile || device.user?.profiles?.length) {
    return null;
  }

  // No associated application/user yet.
  if (!device.user) {
    return {
      stage: "application",
      title: "Continue your Plumbum application",
      body: "Take the next step toward joining Plumbum. Complete your application to get started.",
    };
  }

  // Approved users who haven't created a profile.
  if (device.user.applicationStatus === "APPROVED") {
    return {
      stage: "profile",
      title: "You're approved for Plumbum!",
      body: "Your next step is to complete your profile and join the community.",
    };
  }

  // Submitted applications awaiting review, and other statuses,
  // should not receive onboarding reminders.
  return null;
}

async function sendOnboardingReminder(device, reminder) {
  try {
    await admin.messaging().send({
      token: device.token,

      notification: {
        title: reminder.title,
        body: reminder.body,
      },

      data: {
        type: "onboarding_reminder",
        stage: reminder.stage,
      },
    });

    // Only mark the device after Firebase confirms the send.
    await prisma.deviceToken.update({
      where: { id: device.id },
      data: {
        lastOnboardingNotifiedAt: new Date(),
      },
    });

    return true;
  } catch (error) {
    const code = error?.code;

    if (
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/invalid-registration-token"
    ) {
      console.log(
        `[onboarding-cron] Removing invalid device token: ${device.id}`
      );

      await prisma.deviceToken.deleteMany({
        where: { id: device.id },
      }).catch((deleteError) => {
        console.error(
          "[onboarding-cron] Failed to remove invalid token:",
          deleteError
        );
      });

      return false;
    }

    console.error(
      `[onboarding-cron] Failed to notify device ${device.id}:`,
      error
    );

    return false;
  }
}

async function fireOnboardingNotifications(slotId) {
  if (runningSlots.has(slotId)) {
    console.log(
      `[onboarding-cron] ${slotId} is already running. Skipping.`
    );
    return;
  }

  runningSlots.add(slotId);

  try {
    const devices = await prisma.deviceToken.findMany({
      where: {
        platform: {
          in: ["ios", "android"],
        },
        notificationSlot: slotId,
      },

      select: {
        id: true,
        token: true,
        lastOnboardingNotifiedAt: true,

        user: {
          select: {
            applicationStatus: true,
            profiles: {
              select: {
                id: true,
              },
            },
          },
        },

        profile: {
          select: {
            id: true,
          },
        },
      },
    });

    let sent = 0;
    let skipped = 0;

    for (const device of devices) {
      // One onboarding notification per device per Eastern calendar day.
      if (wasNotifiedToday(device.lastOnboardingNotifiedAt)) {
        skipped++;
        continue;
      }

      const reminder = getReminder(device);

      if (!reminder) {
        skipped++;
        continue;
      }

      const success = await sendOnboardingReminder(
        device,
        reminder
      );

      if (success) {
        sent++;
      }

      // Keep a small gap between sends.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    console.log(
      `[onboarding-cron] ${slotId}: sent ${sent}, skipped ${skipped}`
    );
  } catch (error) {
    console.error(
      `[onboarding-cron] ${slotId} failed:`,
      error
    );
  } finally {
    runningSlots.delete(slotId);
  }
}

function registerOnboardingCrons() {
  for (const [slotId, slot] of Object.entries(ONBOARDING_SLOTS)) {
    cron.schedule(
      slot.cron,
      () => {
        fireOnboardingNotifications(slotId);
      },
      {
        timezone: TIMEZONE,
      }
    );

    console.log(
      `[onboarding-cron] Registered ${slotId} at ${slot.time} ET`
    );
  }
}

module.exports = {
  registerOnboardingCrons,
  fireOnboardingNotifications,
  ONBOARDING_SLOTS,
};
