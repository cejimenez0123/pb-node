
const prisma = require("../db");

const DELETION_GRACE_PERIOD_DAYS = 7;

/**
 * Request account deletion.
 *
 * The account is marked as pending deletion immediately.
 * Authentication / authorization middleware must prevent normal app use
 * while deletion is pending, while still allowing the user to cancel.
 */
async function requestAccountDeletion(userId) {
  if (!userId) {
    throw new Error("A user ID is required.");
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      deletionScheduledFor: true,
    },
  });

  if (!user) {
    throw new Error("User not found.");
  }

  if (user.deletionScheduledFor) {
    return {
      success: true,
      alreadyPending: true,
      deletionScheduledFor: user.deletionScheduledFor,
    };
  }

  const requestedAt = new Date();
  const scheduledFor = new Date(
    requestedAt.getTime() +
      DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000
  );

  await prisma.user.update({
    where: { id: userId },
    data: {
      deletionRequestedAt: requestedAt,
      deletionScheduledFor: scheduledFor,
    },
  });

  return {
    success: true,
    alreadyPending: false,
    deletionRequestedAt: requestedAt,
    deletionScheduledFor: scheduledFor,
  };
}

/**
 * Cancel a pending account deletion.
 */
async function cancelAccountDeletion(userId) {
  if (!userId) {
    throw new Error("A user ID is required.");
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      deletionScheduledFor: true,
    },
  });

  if (!user) {
    throw new Error("User not found.");
  }

  if (!user.deletionScheduledFor) {
    return {
      success: true,
      cancelled: false,
      message: "No pending account deletion.",
    };
  }

  // Do not allow cancellation after the scheduled deadline.
  if (user.deletionScheduledFor <= new Date()) {
    throw new Error(
      "The deletion period has ended. The account is no longer eligible for cancellation."
    );
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      deletionRequestedAt: null,
      deletionScheduledFor: null,
    },
  });

  return {
    success: true,
    cancelled: true,
  };
}

/**
 * Permanently delete one user's account and all profiles.
 *
 * Product rules:
 * - Delete authored stories and story-specific activity.
 * - Preserve collections, but remove their owner.
 * - Preserve comments and messages anonymously.
 * - Preserve reports, detaching the deleted profile.
 * - Preserve photos attached to surviving stories, anonymously.
 * - Delete profile pictures.
 * - Delete blocks in both directions.
 * - Preserve referral records and detach the deleted user.
 */
async function permanentlyDeleteAccount(userId, db = prisma) {
  if (!userId) {
    throw new Error("A user ID is required.");
  }

  return db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        deletionScheduledFor: true,
      },
    });

    if (!user) {
      return {
        success: true,
        alreadyDeleted: true,
      };
    }

    // This function is intended to be called by the scheduled deletion job.
    if (
      !user.deletionScheduledFor ||
      user.deletionScheduledFor > new Date()
    ) {
      throw new Error("This account is not yet eligible for permanent deletion.");
    }

    const profiles = await tx.profile.findMany({
      where: { userId },
      select: {
        id: true,
        profilePictureId: true,
      },
    });

    const profileIds = profiles.map((profile) => profile.id);
    const profilePictureIds = profiles
      .map((profile) => profile.profilePictureId)
      .filter(Boolean);

    const hasProfiles = profileIds.length > 0;

    let storyIds = [];

    if (hasProfiles) {
      const stories = await tx.story.findMany({
        where: {
          authorId: { in: profileIds },
        },
        select: { id: true },
      });

      storyIds = stories.map((story) => story.id);
    }

    const hasStories = storyIds.length > 0;

    /*
     * 1. Preserve referrals and referral attribution.
     *
     * Other users' referredById values point to Referral, not User,
     * so those relationships remain intact.
     */
    await tx.referral.updateMany({
      where: { createdById: userId },
      data: { createdById: null },
    });

    await tx.referralUse.updateMany({
      where: { userId },
      data: { userId: null },
    });

    /*
     * 2. Remove device registrations associated with this user
     *    or any of their profiles.
     */
    await tx.deviceToken.deleteMany({
      where: {
        OR: [
          { userId },
          ...(hasProfiles ? [{ profileId: { in: profileIds } }] : []),
        ],
      },
    });

    if (hasProfiles) {
      /*
       * 3. Remove relationships that should not survive account deletion.
       */

      // Both directions of follows.
      await tx.follow.deleteMany({
        where: {
          OR: [
            { followerId: { in: profileIds } },
            { followingId: { in: profileIds } },
          ],
        },
      });

      // Both directions of blocks.
      await tx.block.deleteMany({
        where: {
          OR: [
            { blockerProfileId: { in: profileIds } },
            { blockedProfileId: { in: profileIds } },
          ],
        },
      });

      // Hashtag follows.
      await tx.hashtagFollower.deleteMany({
        where: {
          followerId: { in: profileIds },
        },
      });

      // User-specific collection favorites / home associations.
      await tx.profileToCollection.deleteMany({
        where: {
          profileId: { in: profileIds },
        },
      });

      // User-specific collection history.
      await tx.userCollectionHistory.deleteMany({
        where: {
          profileId: { in: profileIds },
        },
      });

      // Story roles belonging to the deleted profiles, or involving
      // stories that are about to be deleted.
      await tx.roleToStory.deleteMany({
        where: {
          OR: [
            { profileId: { in: profileIds } },
            ...(hasStories ? [{ storyId: { in: storyIds } }] : []),
          ],
        },
      });

      // Collection roles are permissions assigned to a specific profile.
      // Remove them rather than retaining unusable permissions.
      await tx.roleToCollection.deleteMany({
        where: {
          profileId: { in: profileIds },
        },
      });

      /*
       * 4. Preserve comments and detach the deleted author.
       *    Comments on deleted stories are retained without a story link.
       */
      await tx.comment.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      if (hasStories) {
        await tx.comment.updateMany({
          where: {
            storyId: { in: storyIds },
          },
          data: {
            storyId: null,
          },
        });
      }

      // Preserve hashtag-comment associations, but detach their author.
      await tx.hashtagComment.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      /*
       * 5. Preserve messages and detach their sender.
       */
      await tx.message.updateMany({
        where: {
          senderId: { in: profileIds },
        },
        data: {
          senderId: null,
        },
      });

      /*
       * 6. Preserve reports and detach only the deleted profile's side.
       */
      await tx.report.updateMany({
        where: {
          reporterProfileId: { in: profileIds },
        },
        data: {
          reporterProfileId: null,
        },
      });

      await tx.report.updateMany({
        where: {
          reportedProfileId: { in: profileIds },
        },
        data: {
          reportedProfileId: null,
        },
      });

      /*
       * 7. Preserve collections and their parent/child structure.
       *
       * Collection.profileId is already optional.
       * CollectionToCollection.profileId is already optional.
       */
      await tx.collection.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      await tx.collectionToCollection.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      // Preserve hashtag-to-collection associations, detaching the creator.
      await tx.hashtagCollection.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      /*
       * 8. Remove associations with stories being deleted.
       *
       * StoryToCollection.storyId is optional, but removing these rows
       * is preferable to retaining empty collection entries.
       */
      if (hasStories) {
        await tx.storyToCollection.deleteMany({
          where: {
            storyId: { in: storyIds },
          },
        });
      }

      // For surviving stories, remove the deleted profile's attribution.
      await tx.storyToCollection.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      /*
       * 9. Delete profile pictures, but preserve photos attached to
       *    surviving stories.
       *
       * Photos attached to stories being deleted are removed below.
       */
      const profilePhotoConditions = [
        { purpose: "profile", profileId: { in: profileIds } },
        ...(profilePictureIds.length
          ? [{ id: { in: profilePictureIds } }]
          : []),
      ];

      await tx.photo.deleteMany({
        where: {
          OR: profilePhotoConditions,
        },
      });

      // Preserve other photos uploaded by the deleted profiles anonymously.
      await tx.photo.updateMany({
        where: {
          profileId: { in: profileIds },
        },
        data: {
          profileId: null,
        },
      });

      /*
       * 10. Remove activity and hashtag records associated with deleted
       *     stories or profiles.
       */
      await tx.userStoryLike.deleteMany({
        where: {
          OR: [
            { profileId: { in: profileIds } },
            ...(hasStories ? [{ storyId: { in: storyIds } }] : []),
          ],
        },
      });

      await tx.userStoryHistory.deleteMany({
        where: {
          OR: [
            { profileId: { in: profileIds } },
            ...(hasStories ? [{ storyId: { in: storyIds } }] : []),
          ],
        },
      });

      await tx.hashtagStory.deleteMany({
        where: {
          OR: [
            { profileId: { in: profileIds } },
            ...(hasStories ? [{ storyId: { in: storyIds } }] : []),
          ],
        },
      });

      /*
       * 11. DailyPrompt.storyId is a plain string, not a Prisma relation.
       *     Remove prompts pointing to stories that are being deleted.
       */
      if (hasStories) {
        await tx.dailyPrompt.deleteMany({
          where: {
            storyId: { in: storyIds },
          },
        });

        // Delete photos attached to the stories being deleted.
        await tx.photo.deleteMany({
          where: {
            storyId: { in: storyIds },
          },
        });

        // Finally delete authored stories.
        await tx.story.deleteMany({
          where: {
            id: { in: storyIds },
          },
        });
      }

      /*
       * 12. Remove deleted profile IDs from actorIds arrays on other
       *     users' notifications.
       *
       * actorIds is a scalar list, not a Prisma relation.
       */
      const notifications = await tx.notification.findMany({
        where: {
          actorIds: { hasSome: profileIds },
        },
        select: {
          id: true,
          actorIds: true,
        },
      });

      for (const notification of notifications) {
        const remainingActorIds = notification.actorIds.filter(
          (actorId) => !profileIds.includes(actorId)
        );

        await tx.notification.update({
          where: { id: notification.id },
          data: {
            actorIds: remainingActorIds,
          },
        });
      }

      /*
       * 13. Delete the profiles.
       *
       * Profile notifications are removed through the schema's
       * onDelete: Cascade relation.
       */
      await tx.profile.deleteMany({
        where: {
          id: { in: profileIds },
        },
      });
    }

    /*
     * 14. Delete the user.
     *
     * UserGroup rows are removed through onDelete: Cascade.
     * Referral and ReferralUse records have already been detached.
     */
    await tx.user.delete({
      where: { id: userId },
    });

    return {
      success: true,
      deletedUserId: userId,
      deletedProfileCount: profileIds.length,
      deletedStoryCount: storyIds.length,
    };
  });
}

/**
 * Scheduled job entry point.
 *
 * Call this periodically (for example, once per hour).
 * It only permanently deletes accounts whose grace period has expired.
 */
async function finalizeDueAccountDeletions() {
  const now = new Date();

  const dueUsers = await prisma.user.findMany({
    where: {
      deletionScheduledFor: {
        lte: now,
      },
    },
    select: {
      id: true,
    },
  });

  const results = [];

  for (const user of dueUsers) {
    try {
      const result = await permanentlyDeleteAccount(user.id);
      results.push({
        userId: user.id,
        success: true,
        result,
      });
    } catch (error) {
      results.push({
        userId: user.id,
        success: false,
        error: error.message,
      });
    }
  }

  return results;
}

module.exports = {
  requestAccountDeletion,
  cancelAccountDeletion,
  permanentlyDeleteAccount,
  finalizeDueAccountDeletions,
};
