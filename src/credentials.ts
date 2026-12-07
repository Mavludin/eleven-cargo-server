import bcrypt from "bcryptjs";
import { FieldValue } from "firebase-admin/firestore";

import { db } from "./firebase";

const CREDENTIALS_COLLECTION = "credentials";
const BCRYPT_ROUNDS = 10;

const credentialsRef = (userId: string) => {
  return db.collection(CREDENTIALS_COLLECTION).doc(userId);
};

const hashPassword = (password: string) => {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
};

export const getPasswordHash = async (userId: string) => {
  const passwordHash = (await credentialsRef(userId).get()).get("passwordHash");

  return typeof passwordHash === "string" ? passwordHash : undefined;
};

export const isPasswordMatchingHash = (password: string, passwordHash?: string) => {
  return passwordHash ? bcrypt.compare(password, passwordHash) : Promise.resolve(false);
};

export const setUserPassword = async (userId: string, password: string) => {
  const batch = db.batch();

  batch.set(credentialsRef(userId), {
    passwordHash: await hashPassword(password),
    updatedAt: new Date().toISOString(),
  });
  batch.update(db.collection("users").doc(userId), { password: FieldValue.delete() });

  await batch.commit();
};
