import { FieldValue } from "firebase-admin/firestore";
import type { SendResponse } from "firebase-admin/messaging";

import { db, messaging } from "./firebase";
import type { PushTokenEntry, UserItem } from "./types";

type TokenRef = {
  userId: string;
  deviceId: string;
  token: string;
  updatedAt: string;
};

const PUSH_PAYLOAD_SCREEN_SHIPMENTS = "shipments";
const PUSH_PAYLOAD_SORT_NEW = "new";
const PUSH_PAYLOAD_FILTER_ACTIVE = "active";

export type PushSendStats = {
  recipients: number;
  sent: number;
};

export const buildLinkedUsersReverseMap = (users: UserItem[]) => {
  const reverseMap = new Map<string, string[]>();

  for (const user of users) {
    for (const linkedId of user.linkedUsersIds ?? []) {
      const parents = reverseMap.get(linkedId) ?? [];
      parents.push(user.id);
      reverseMap.set(linkedId, parents);
    }
  }

  return reverseMap;
};

export const resolveNotificationTargets = (
  newOrdersByOwner: Map<string, string[]>,
  linkedUsersReverseMap: Map<string, string[]>,
) => {
  const targets = new Map<string, string[]>();

  for (const [ownerId, codes] of newOrdersByOwner) {
    const recipientIds = new Set<string>([ownerId, ...(linkedUsersReverseMap.get(ownerId) ?? [])]);

    for (const recipientId of recipientIds) {
      const existing = targets.get(recipientId) ?? [];
      targets.set(recipientId, [...existing, ...codes]);
    }
  }

  for (const [recipientId, codes] of targets) {
    targets.set(recipientId, Array.from(new Set(codes)));
  }

  return targets;
};

const getPluralForm = (count: number, one: string, two: string, five: string) => {
  const n = Math.abs(count) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return five;
  if (n1 > 1 && n1 < 5) return two;
  if (n1 === 1) return one;
  return five;
};

const buildNotificationBody = (count: number) => {
  if (count === 1) return "Ваш груз выехал";

  const text = getPluralForm(count, "новая отправка", "новые отправки", "новых отправок");
  return `Ваши грузы выехали: ${count} ${text}`;
};

const buildShipmentsPushData = (newOrdersCount: number) => {
  return {
    screen: PUSH_PAYLOAD_SCREEN_SHIPMENTS,
    sort: PUSH_PAYLOAD_SORT_NEW,
    filter: PUSH_PAYLOAD_FILTER_ACTIVE,
    newOrdersCount: String(newOrdersCount),
  };
};

const getTokenUpdatedAt = (entry: PushTokenEntry) => {
  return typeof entry.updatedAt === "string" ? entry.updatedAt : "";
};

const getLatestUpdatedAtByToken = (users: UserItem[]) => {
  const latest = new Map<string, string>();

  for (const user of users) {
    for (const entry of Object.values(user.pushTokens ?? {})) {
      if (!entry?.token) continue;

      const updatedAt = getTokenUpdatedAt(entry);
      if (updatedAt > (latest.get(entry.token) ?? "")) latest.set(entry.token, updatedAt);
    }
  }

  return latest;
};

const collectTokenRefs = (
  users: UserItem[],
  recipientIds: Iterable<string>,
  latestUpdatedAtByToken: Map<string, string>,
) => {
  const usersById = new Map(users.map((user) => [user.id, user]));
  const refs: TokenRef[] = [];
  const staleRefs: TokenRef[] = [];

  for (const recipientId of recipientIds) {
    const user = usersById.get(recipientId);
    if (!user?.pushTokens) continue;

    for (const [deviceId, entry] of Object.entries(user.pushTokens)) {
      if (!entry?.token) continue;

      const ref = { userId: recipientId, deviceId, token: entry.token, updatedAt: getTokenUpdatedAt(entry) };
      const isStale = ref.updatedAt < (latestUpdatedAtByToken.get(entry.token) ?? "");

      (isStale ? staleRefs : refs).push(ref);
    }
  }

  return { refs, staleRefs };
};

const isUnchangedTokenEntry = (value: unknown, ref: TokenRef) => {
  if (typeof value !== "object" || value === null) return false;

  const updatedAt = "updatedAt" in value && typeof value.updatedAt === "string" ? value.updatedAt : "";

  return "token" in value && value.token === ref.token && updatedAt === ref.updatedAt;
};

const removeStaleTokens = async (refs: TokenRef[]) => {
  const results = await Promise.allSettled(
    refs.map((ref) => {
      const userRef = db.collection("users").doc(ref.userId);
      const field = `pushTokens.${ref.deviceId}`;

      return db.runTransaction(async (transaction) => {
        const user = await transaction.get(userRef);
        if (!isUnchangedTokenEntry(user.get(field), ref)) return;

        transaction.update(userRef, { [field]: FieldValue.delete() });
      });
    }),
  );

  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;

    console.error("Stale push token removal failed:", {
      userId: refs[index]?.userId,
      deviceId: refs[index]?.deviceId,
      error: result.reason,
    });
  });
};

const removeInvalidTokens = async (refs: TokenRef[], responses: SendResponse[]) => {
  const updates: Array<Promise<unknown>> = [];

  responses.forEach((response, index) => {
    const ref = refs[index];

    if (!response.success) {
      console.error("Push send failed:", {
        userId: ref?.userId,
        deviceId: ref?.deviceId,
        code: response.error?.code,
        message: response.error?.message,
      });
    }

    if (response.success) return;

    const errorCode = response.error?.code;
    if (
      errorCode !== "messaging/registration-token-not-registered" &&
      errorCode !== "messaging/invalid-registration-token"
    ) {
      return;
    }

    if (!ref) return;

    updates.push(
      db.collection("users").doc(ref.userId).update({
        [`pushTokens.${ref.deviceId}`]: FieldValue.delete(),
      }),
    );
  });

  if (updates.length > 0) {
    await Promise.allSettled(updates);
  }
};

const sendPushToRecipient = async (recipientId: string, count: number, tokenRefs: TokenRef[]) => {
  const tokens = tokenRefs.map((ref) => ref.token);
  const title = "Eleven Cargo";
  const body = buildNotificationBody(count);

  console.log("Push send start:", {
    recipientId,
    deviceIds: tokenRefs.map((ref) => ref.deviceId),
    tokenCount: tokens.length,
    newOrdersCount: count,
  });

  const response = await messaging.sendEachForMulticast({
    tokens,
    notification: {
      title,
      body,
    },
    data: buildShipmentsPushData(count),
    apns: {
      headers: {
        "apns-priority": "10",
        "apns-push-type": "alert",
      },
      payload: {
        aps: {
          alert: {
            title,
            body,
          },
          sound: "default",
        },
      },
    },
    android: {
      priority: "high",
      notification: {
        sound: "default",
      },
    },
  });

  console.log("Push send result:", {
    recipientId,
    successCount: response.successCount,
    failureCount: response.failureCount,
  });

  await removeInvalidTokens(tokenRefs, response.responses);

  return response.successCount;
};

export const sendNewOrdersPushNotifications = async (
  newOrdersByOwner: Map<string, string[]>,
  users: UserItem[],
): Promise<PushSendStats> => {
  if (newOrdersByOwner.size === 0) {
    return { recipients: 0, sent: 0 };
  }

  const linkedUsersReverseMap = buildLinkedUsersReverseMap(users);
  const targets = resolveNotificationTargets(newOrdersByOwner, linkedUsersReverseMap);

  if (targets.size === 0) {
    return { recipients: 0, sent: 0 };
  }

  const latestUpdatedAtByToken = getLatestUpdatedAtByToken(users);
  let sent = 0;
  let recipientsWithTokens = 0;

  for (const [recipientId, codes] of targets) {
    const { refs: tokenRefs, staleRefs } = collectTokenRefs(users, [recipientId], latestUpdatedAtByToken);

    if (staleRefs.length > 0) {
      console.log("Stale push tokens:", { recipientId, deviceIds: staleRefs.map((ref) => ref.deviceId) });
      await removeStaleTokens(staleRefs);
    }

    if (tokenRefs.length === 0) continue;

    recipientsWithTokens += 1;

    try {
      sent += await sendPushToRecipient(recipientId, codes.length, tokenRefs);
    } catch (error) {
      console.error("Push send to recipient failed:", { recipientId, error });
    }
  }

  return {
    recipients: recipientsWithTokens,
    sent,
  };
};
