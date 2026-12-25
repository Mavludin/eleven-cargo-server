export const ORDER_ITEM_KEYS = [
  "КОД",
  "Тип дороги",
  "Номер накладной",
  "Вес",
  "Куб",
  "Плотность",
  "Сумма/",
  "Страховка",
  "Сумма \nстраховки",
  "Цена",
  "Наименование",
  "Наша упаковка",
  "Вид упаковки",
  "перегруз",
  "Наш тариф",
  "Сумма/$",
  "Прибыль с заказа",
  "Дата прибытия мск\"",
  "оплачено дата",
] as const;

export const REQUIRED_ORDER_ITEM_KEYS = ORDER_ITEM_KEYS.filter((key) => {
  return key !== "перегруз" && key !== "Вид упаковки";
});

type ImportOrderKey = (typeof ORDER_ITEM_KEYS)[number];
export type ImportOrderItem = Record<ImportOrderKey, string> & { "Упаковочный"?: string };

export type PushTokenEntry = {
  token: string;
  platform?: string;
  updatedAt?: string;
};

export type UserItem = {
  id: string;
  code: string;
  linkedUsersIds?: string[];
  pushTokens?: Record<string, PushTokenEntry>;
};

export type OrderItem = {
  id: string;
  userId: string;
  code: string;
  paymentDate: string | null;
  arrivalDate?: string | null;
  paymentStatus?: "wait" | "paid";
  deliveryPeriod: string;
  createdate?: string;
  packingList?: string;
  invoice: {
    title: string;
    weight?: number;
    volume?: number;
    percent?: number;
    goods?: number;
    insurance?: number;
    package?: number;
    packageType?: string;
    offload?: number;
    elevenRate?: number;
    finalPrice?: number;
  };
};

export type OrderInternals = {
  density?: number;
  carrierRate?: number;
  carrierCost?: number;
  profit?: number;
};

export type ImportStats = {
  totalRows: number;
  validRows: number;
  created: number;
  updated: number;
  skippedMissingUsers: number;
  skippedDuplicateUsers: number;
  skippedMissingOrderCodes: number;
  skippedEmptyRows: number;
  pushRecipients: number;
  pushNotificationsSent: number;
  duplicateOrderCodes: string[];
  duplicateUserCodes: string[];
  codeCollisions: string[];
  unrecognizedDates: string[];
};
