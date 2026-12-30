import { ObjectId, type Db, type WithId } from "mongodb";
import { hashPassword } from "better-auth/crypto";
import { getDatabase } from "../config/database.js";
import { dhakaDateString } from "../lib/dhaka-date.js";
import type { UserRole } from "../lib/auth-policy.js";
import {
  CollectionRequestModel,
  type PickupTimeSlot,
  type RequestStatus,
} from "../models/collection-request.js";
import { NotificationModel } from "../models/notification.js";
import {
  PaymentModel,
  type PaymentDocument,
  type PaymentTimelineEntry,
} from "../models/payment.js";
import { RecyclingCenterModel } from "../models/recycling-center.js";
import { ServiceAreaModel } from "../models/service-area.js";
import { WasteCategoryModel } from "../models/waste-category.js";
import {
  approveAdminRequest,
  rejectAdminRequest,
} from "./admin-requests.js";
import {
  authUserCollection,
  toMeResponse,
  type AuthUserDocument,
  type AuthUserRecord,
  type MeResponse,
} from "./auth-users.js";
import { seedCatalog } from "./catalog-seed.js";
import {
  cancelCustomerRequest,
  createCustomerRequest,
} from "./customer-requests.js";
import {
  completeOperatorRequest,
  saveOperatorItemRecycling,
} from "./operator-recycling.js";
import {
  confirmOperatorFinalFee,
  getOperatorRequestDetail,
  recordOperatorCollection,
  scheduleOperatorRequest,
} from "./operator-requests.js";
import {
  applyVerifiedOutcome,
  createCustomerPayment,
} from "./payments.js";
import type {
  PaymentProviderAdapter,
  VerifiedProviderOutcome,
} from "./payment-provider.js";

/**
 * Development-only dashboard demo seed. It drives the real services end to
 * end (request creation, approval, scheduling, collection, fee confirmation,
 * verified payment and recycling) so every invariant, timeline event and
 * notification matches the production workflow. It never runs in test or
 * production environments.
 */

export const DEMO_SEED_KEY = "dashboard-demo-v1";
export const DEMO_ACCOUNT_PASSWORD = "Demo1234";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface DemoAccountDefinition {
  key: string;
  name: string;
  email: string;
  phone: string;
  role: UserRole;
}

const DEMO_ACCOUNTS: DemoAccountDefinition[] = [
  {
    key: "nusrat",
    name: "Nusrat Jahan",
    email: "nusrat.jahan@example.com",
    phone: "01711001101",
    role: "customer",
  },
  {
    key: "tanvir",
    name: "Tanvir Ahmed",
    email: "tanvir.ahmed@example.com",
    phone: "01711001102",
    role: "customer",
  },
  {
    key: "farhana",
    name: "Farhana Rahman",
    email: "farhana.rahman@example.com",
    phone: "01711001103",
    role: "customer",
  },
  {
    key: "mehedi",
    name: "Mehedi Hasan",
    email: "mehedi.hasan@example.com",
    phone: "01711001104",
    role: "customer",
  },
  {
    key: "rafiq",
    name: "Rafiq Islam",
    email: "rafiq.islam@example.com",
    phone: "01811002201",
    role: "operator",
  },
  {
    key: "shafiq",
    name: "Shafiqul Karim",
    email: "shafiqul.karim@example.com",
    phone: "01811002202",
    role: "operator",
  },
];

const FALLBACK_ACCOUNTS: Record<UserRole, DemoAccountDefinition> = {
  admin: {
    key: "admin",
    name: "Demo Admin",
    email: "admin.demo@example.com",
    phone: "01911003301",
    role: "admin",
  },
  customer: {
    key: "primary-customer",
    name: "Demo Customer",
    email: "customer.demo@example.com",
    phone: "01911003302",
    role: "customer",
  },
  operator: {
    key: "primary-operator",
    name: "Demo Operator",
    email: "operator.demo@example.com",
    phone: "01911003303",
    role: "operator",
  },
};

type CustomerKey = "primary" | "nusrat" | "tanvir" | "farhana" | "mehedi";
type OperatorKey = "primary" | "rafiq" | "shafiq";

interface SeedItemSpec {
  category: string;
  estimatedGrams: number;
  actualGrams: number;
  description: string;
  /** Share of actual collected weight that is recyclable (0-1). */
  recyclableRatio: number;
}

interface SeedRequestSpec {
  key: string;
  customer: CustomerKey;
  operator: OperatorKey;
  area: string;
  addressLine: string;
  timeSlot: PickupTimeSlot;
  instructions: string;
  target: Exclude<RequestStatus, "REJECTED" | "CANCELLED"> | "REJECTED" | "CANCELLED";
  daysAgo: number;
  items: SeedItemSpec[];
  paymentMethod?: string;
  rejectReason?: string;
  cancelReason?: string;
}

const SEED_REQUESTS: SeedRequestSpec[] = [
  {
    key: "jul-gulshan",
    customer: "primary",
    operator: "primary",
    area: "Gulshan",
    addressLine: "House 14, Road 7, Gulshan 1, Dhaka 1212",
    timeSlot: "MORNING",
    instructions: "Please call before entering the building gate.",
    target: "COMPLETED",
    daysAgo: 162,
    items: [
      {
        category: "plastic",
        estimatedGrams: 12_000,
        actualGrams: 12_400,
        description: "Clean PET bottles and detergent jugs.",
        recyclableRatio: 0.9,
      },
      {
        category: "paper",
        estimatedGrams: 18_000,
        actualGrams: 17_600,
        description: "Flattened cardboard boxes and office paper.",
        recyclableRatio: 0.86,
      },
    ],
    paymentMethod: "bKash",
  },
  {
    key: "aug-dhanmondi",
    customer: "nusrat",
    operator: "rafiq",
    area: "Dhanmondi",
    addressLine: "Flat 5B, Road 12, Dhanmondi, Dhaka 1209",
    timeSlot: "AFTERNOON",
    instructions: "Use the service stairs beside the parking gate.",
    target: "COMPLETED",
    daysAgo: 146,
    items: [
      {
        category: "organic",
        estimatedGrams: 45_000,
        actualGrams: 43_200,
        description: "Fruit peels, vegetable scraps and garden leaves.",
        recyclableRatio: 0.94,
      },
      {
        category: "paper",
        estimatedGrams: 9_000,
        actualGrams: 9_400,
        description: "Newspapers and clean food cartons.",
        recyclableRatio: 0.84,
      },
    ],
    paymentMethod: "Nagad",
  },
  {
    key: "aug-uttara",
    customer: "tanvir",
    operator: "primary",
    area: "Uttara",
    addressLine: "House 22, Sector 7, Uttara, Dhaka 1230",
    timeSlot: "EVENING",
    instructions: "Collect from the ground-floor utility room.",
    target: "COMPLETED",
    daysAgo: 128,
    items: [
      {
        category: "metal",
        estimatedGrams: 8_500,
        actualGrams: 8_200,
        description: "Aluminium cans and small steel tins.",
        recyclableRatio: 0.92,
      },
      {
        category: "plastic",
        estimatedGrams: 7_500,
        actualGrams: 7_900,
        description: "Mixed shampoo and oil bottles.",
        recyclableRatio: 0.88,
      },
    ],
    paymentMethod: "Card",
  },
  {
    key: "sep-mirpur",
    customer: "primary",
    operator: "shafiq",
    area: "Mirpur",
    addressLine: "Block C, Road 3, Mirpur 10, Dhaka 1216",
    timeSlot: "MORNING",
    instructions: "Two bags will be kept beside the guard desk.",
    target: "COMPLETED",
    daysAgo: 111,
    items: [
      {
        category: "e-waste",
        estimatedGrams: 4_200,
        actualGrams: 3_900,
        description: "Chargers, cables and two old keyboards.",
        recyclableRatio: 0.8,
      },
      {
        category: "plastic",
        estimatedGrams: 6_000,
        actualGrams: 6_100,
        description: "Rigid plastic crates and lids.",
        recyclableRatio: 0.9,
      },
    ],
    paymentMethod: "bKash",
  },
  {
    key: "sep-banani",
    customer: "farhana",
    operator: "primary",
    area: "Banani",
    addressLine: "House 8, Road 11, Banani, Dhaka 1213",
    timeSlot: "AFTERNOON",
    instructions: "Ring the bell for the second-floor office.",
    target: "COMPLETED",
    daysAgo: 96,
    items: [
      {
        category: "glass",
        estimatedGrams: 15_000,
        actualGrams: 14_700,
        description: "Rinsed beverage bottles in separate crates.",
        recyclableRatio: 0.92,
      },
      {
        category: "organic",
        estimatedGrams: 28_000,
        actualGrams: 29_200,
        description: "Canteen vegetable trimmings.",
        recyclableRatio: 0.95,
      },
    ],
    paymentMethod: "Rocket",
  },
  {
    key: "oct-mohammadpur",
    customer: "mehedi",
    operator: "rafiq",
    area: "Mohammadpur",
    addressLine: "House 31, Block D, Mohammadpur, Dhaka 1207",
    timeSlot: "EVENING",
    instructions: "Call the caretaker at the side entrance.",
    target: "COMPLETED",
    daysAgo: 82,
    items: [
      {
        category: "paper",
        estimatedGrams: 22_000,
        actualGrams: 21_500,
        description: "Office files, magazines and cartons.",
        recyclableRatio: 0.85,
      },
      {
        category: "plastic",
        estimatedGrams: 11_000,
        actualGrams: 11_500,
        description: "Household bottles and food tubs.",
        recyclableRatio: 0.89,
      },
    ],
    paymentMethod: "Nagad",
  },
  {
    key: "oct-bashundhara",
    customer: "primary",
    operator: "shafiq",
    area: "Bashundhara R/A",
    addressLine: "Block H, Road 5, Bashundhara R/A, Dhaka 1229",
    timeSlot: "MORNING",
    instructions: "Pickup from the main reception desk.",
    target: "COMPLETED",
    daysAgo: 68,
    items: [
      {
        category: "metal",
        estimatedGrams: 5_000,
        actualGrams: 5_300,
        description: "Food tins, bottle caps and small hardware.",
        recyclableRatio: 0.91,
      },
      {
        category: "e-waste",
        estimatedGrams: 2_600,
        actualGrams: 2_450,
        description: "Adapters, router and mobile accessories.",
        recyclableRatio: 0.78,
      },
    ],
    paymentMethod: "Card",
  },
  {
    key: "nov-gulshan",
    customer: "nusrat",
    operator: "primary",
    area: "Gulshan",
    addressLine: "Apartment 3A, Road 4, Gulshan 2, Dhaka 1212",
    timeSlot: "AFTERNOON",
    instructions: "Collect from the service lobby.",
    target: "COMPLETED",
    daysAgo: 54,
    items: [
      {
        category: "plastic",
        estimatedGrams: 16_000,
        actualGrams: 15_800,
        description: "Clean bottles, jars and shopping bags.",
        recyclableRatio: 0.87,
      },
      {
        category: "glass",
        estimatedGrams: 12_000,
        actualGrams: 12_400,
        description: "Mixed clear and green glass bottles.",
        recyclableRatio: 0.93,
      },
      {
        category: "paper",
        estimatedGrams: 8_000,
        actualGrams: 7_800,
        description: "Cardboard cartons and newspapers.",
        recyclableRatio: 0.83,
      },
    ],
    paymentMethod: "bKash",
  },
  {
    key: "nov-uttara",
    customer: "tanvir",
    operator: "rafiq",
    area: "Uttara",
    addressLine: "House 9, Road 12, Sector 4, Uttara, Dhaka 1230",
    timeSlot: "MORNING",
    instructions: "Gate opens at 9 am; call on arrival.",
    target: "COMPLETED",
    daysAgo: 41,
    items: [
      {
        category: "organic",
        estimatedGrams: 38_000,
        actualGrams: 36_500,
        description: "Kitchen scraps and dried leaves.",
        recyclableRatio: 0.96,
      },
      {
        category: "metal",
        estimatedGrams: 4_500,
        actualGrams: 4_700,
        description: "Beverage cans and foil trays.",
        recyclableRatio: 0.9,
      },
    ],
    paymentMethod: "Nagad",
  },
  {
    key: "dec-dhanmondi",
    customer: "farhana",
    operator: "primary",
    area: "Dhanmondi",
    addressLine: "House 42, Road 15, Dhanmondi, Dhaka 1209",
    timeSlot: "EVENING",
    instructions: "Use the side gate near the garden.",
    target: "COMPLETED",
    daysAgo: 29,
    items: [
      {
        category: "plastic",
        estimatedGrams: 13_000,
        actualGrams: 13_500,
        description: "PET bottles and plastic food containers.",
        recyclableRatio: 0.9,
      },
      {
        category: "glass",
        estimatedGrams: 9_000,
        actualGrams: 8_800,
        description: "Rinsed glass jars.",
        recyclableRatio: 0.94,
      },
    ],
    paymentMethod: "Rocket",
  },
  {
    key: "dec-mirpur",
    customer: "primary",
    operator: "rafiq",
    area: "Mirpur",
    addressLine: "House 17, Road 7, Mirpur DOHS, Dhaka 1216",
    timeSlot: "MORNING",
    instructions: "Two boxes will be at the front porch.",
    target: "COMPLETED",
    daysAgo: 18,
    items: [
      {
        category: "e-waste",
        estimatedGrams: 3_400,
        actualGrams: 3_600,
        description: "Old phone, chargers and power strips.",
        recyclableRatio: 0.77,
      },
      {
        category: "metal",
        estimatedGrams: 3_800,
        actualGrams: 3_700,
        description: "Steel cans and wire scraps.",
        recyclableRatio: 0.91,
      },
      {
        category: "paper",
        estimatedGrams: 7_000,
        actualGrams: 7_200,
        description: "Cardboard packaging and printed sheets.",
        recyclableRatio: 0.85,
      },
    ],
    paymentMethod: "bKash",
  },
  {
    key: "dec-banani",
    customer: "mehedi",
    operator: "shafiq",
    area: "Banani",
    addressLine: "House 20, Road 6, Banani, Dhaka 1213",
    timeSlot: "AFTERNOON",
    instructions: "Collect from the back gate.",
    target: "COMPLETED",
    daysAgo: 10,
    items: [
      {
        category: "organic",
        estimatedGrams: 30_000,
        actualGrams: 31_000,
        description: "Fruit and vegetable scraps.",
        recyclableRatio: 0.95,
      },
      {
        category: "plastic",
        estimatedGrams: 8_000,
        actualGrams: 7_800,
        description: "Clean plastic tubs and bottles.",
        recyclableRatio: 0.88,
      },
    ],
    paymentMethod: "Card",
  },
  {
    key: "dec-recent-completed",
    customer: "nusrat",
    operator: "primary",
    area: "Mohammadpur",
    addressLine: "House 6, Road 2, Mohammadpur, Dhaka 1207",
    timeSlot: "EVENING",
    instructions: "Please keep the recyclables separate.",
    target: "COMPLETED",
    daysAgo: 7,
    items: [
      {
        category: "paper",
        estimatedGrams: 15_000,
        actualGrams: 14_600,
        description: "Newspapers, books and cartons.",
        recyclableRatio: 0.84,
      },
      {
        category: "glass",
        estimatedGrams: 6_000,
        actualGrams: 6_300,
        description: "Glass bottles and jars.",
        recyclableRatio: 0.92,
      },
    ],
    paymentMethod: "Nagad",
  },
  {
    key: "dec-paid-pending-1",
    customer: "primary",
    operator: "primary",
    area: "Gulshan",
    addressLine: "House 5, Road 10, Gulshan 1, Dhaka 1212",
    timeSlot: "MORNING",
    instructions: "Reception will hand over the waste bags.",
    target: "PAID",
    daysAgo: 5,
    items: [
      {
        category: "plastic",
        estimatedGrams: 14_000,
        actualGrams: 13_800,
        description: "Bottles, jugs and food containers.",
        recyclableRatio: 0.9,
      },
      {
        category: "e-waste",
        estimatedGrams: 3_000,
        actualGrams: 3_200,
        description: "Cables and small electronic accessories.",
        recyclableRatio: 0.78,
      },
    ],
    paymentMethod: "bKash",
  },
  {
    key: "dec-paid-pending-2",
    customer: "tanvir",
    operator: "shafiq",
    area: "Bashundhara R/A",
    addressLine: "Block C, Road 9, Bashundhara R/A, Dhaka 1229",
    timeSlot: "AFTERNOON",
    instructions: "Call on arrival at the security desk.",
    target: "PAID",
    daysAgo: 4,
    items: [
      {
        category: "metal",
        estimatedGrams: 6_000,
        actualGrams: 5_800,
        description: "Aluminium cans and steel tins.",
        recyclableRatio: 0.91,
      },
    ],
    paymentMethod: "Card",
  },
  {
    key: "dec-awaiting-primary",
    customer: "primary",
    operator: "primary",
    area: "Uttara",
    addressLine: "House 11, Road 18, Sector 10, Uttara, Dhaka 1230",
    timeSlot: "EVENING",
    instructions: "Leave the bags with the ground-floor guard.",
    target: "AWAITING_PAYMENT",
    daysAgo: 3,
    items: [
      {
        category: "organic",
        estimatedGrams: 26_000,
        actualGrams: 25_200,
        description: "Kitchen scraps and garden clippings.",
        recyclableRatio: 0.95,
      },
      {
        category: "paper",
        estimatedGrams: 10_000,
        actualGrams: 10_400,
        description: "Cardboard boxes and paper bags.",
        recyclableRatio: 0.84,
      },
    ],
  },
  {
    key: "dec-awaiting-2",
    customer: "farhana",
    operator: "rafiq",
    area: "Dhanmondi",
    addressLine: "House 18, Road 27, Dhanmondi, Dhaka 1209",
    timeSlot: "MORNING",
    instructions: "Collect from the residential garage.",
    target: "AWAITING_PAYMENT",
    daysAgo: 2,
    items: [
      {
        category: "glass",
        estimatedGrams: 11_000,
        actualGrams: 11_400,
        description: "Assorted glass jars and bottles.",
        recyclableRatio: 0.93,
      },
    ],
  },
  {
    key: "dec-collected",
    customer: "mehedi",
    operator: "primary",
    area: "Mirpur",
    addressLine: "House 25, Road 4, Mirpur 1, Dhaka 1216",
    timeSlot: "AFTERNOON",
    instructions: "Collection point is beside the main stairwell.",
    target: "COLLECTED",
    daysAgo: 2,
    items: [
      {
        category: "plastic",
        estimatedGrams: 9_000,
        actualGrams: 9_200,
        description: "Mixed household plastic packaging.",
        recyclableRatio: 0.88,
      },
      {
        category: "metal",
        estimatedGrams: 2_500,
        actualGrams: 2_400,
        description: "Food cans and lids.",
        recyclableRatio: 0.9,
      },
    ],
  },
  {
    key: "dec-scheduled-primary",
    customer: "primary",
    operator: "rafiq",
    area: "Banani",
    addressLine: "House 32, Road 13, Banani, Dhaka 1213",
    timeSlot: "MORNING",
    instructions: "Pickup from the parking level.",
    target: "SCHEDULED",
    daysAgo: 1,
    items: [
      {
        category: "plastic",
        estimatedGrams: 10_000,
        actualGrams: 10_200,
        description: "Clean bottles and food tubs.",
        recyclableRatio: 0.89,
      },
    ],
  },
  {
    key: "dec-scheduled-2",
    customer: "nusrat",
    operator: "primary",
    area: "Gulshan",
    addressLine: "House 7, Road 3, Gulshan 2, Dhaka 1212",
    timeSlot: "AFTERNOON",
    instructions: "Call the apartment manager.",
    target: "SCHEDULED",
    daysAgo: 0,
    items: [
      {
        category: "glass",
        estimatedGrams: 7_000,
        actualGrams: 7_200,
        description: "Rinsed glass bottles.",
        recyclableRatio: 0.93,
      },
      {
        category: "organic",
        estimatedGrams: 18_000,
        actualGrams: 17_500,
        description: "Vegetable waste from the kitchen.",
        recyclableRatio: 0.95,
      },
    ],
  },
  {
    key: "dec-approved-1",
    customer: "tanvir",
    operator: "primary",
    area: "Uttara",
    addressLine: "House 14, Road 6, Sector 3, Uttara, Dhaka 1230",
    timeSlot: "EVENING",
    instructions: "Collect after 5 pm from the gate.",
    target: "APPROVED",
    daysAgo: 0,
    items: [
      {
        category: "metal",
        estimatedGrams: 4_000,
        actualGrams: 3_900,
        description: "Aluminium cans and foil trays.",
        recyclableRatio: 0.9,
      },
    ],
  },
  {
    key: "dec-approved-2",
    customer: "mehedi",
    operator: "shafiq",
    area: "Mohammadpur",
    addressLine: "House 12, Road 1, Mohammadpur, Dhaka 1207",
    timeSlot: "MORNING",
    instructions: "Waste will be kept at the side gate.",
    target: "APPROVED",
    daysAgo: 1,
    items: [
      {
        category: "e-waste",
        estimatedGrams: 2_200,
        actualGrams: 2_300,
        description: "Old charger, mouse and cables.",
        recyclableRatio: 0.79,
      },
      {
        category: "plastic",
        estimatedGrams: 5_000,
        actualGrams: 5_100,
        description: "Household plastic containers.",
        recyclableRatio: 0.88,
      },
    ],
  },
  {
    key: "dec-requested-1",
    customer: "primary",
    operator: "primary",
    area: "Dhanmondi",
    addressLine: "House 3, Road 9, Dhanmondi, Dhaka 1209",
    timeSlot: "AFTERNOON",
    instructions: "Please bring two collection sacks.",
    target: "REQUESTED",
    daysAgo: 0,
    items: [
      {
        category: "paper",
        estimatedGrams: 8_000,
        actualGrams: 8_000,
        description: "Cardboard cartons and newspapers.",
        recyclableRatio: 0.85,
      },
      {
        category: "plastic",
        estimatedGrams: 6_000,
        actualGrams: 6_000,
        description: "Plastic bottles and tubs.",
        recyclableRatio: 0.9,
      },
    ],
  },
  {
    key: "dec-requested-2",
    customer: "nusrat",
    operator: "rafiq",
    area: "Gulshan",
    addressLine: "House 29, Road 12, Gulshan 1, Dhaka 1212",
    timeSlot: "EVENING",
    instructions: "Pickup from the ground-floor storage room.",
    target: "REQUESTED",
    daysAgo: 0,
    items: [
      {
        category: "organic",
        estimatedGrams: 22_000,
        actualGrams: 22_000,
        description: "Fruit and vegetable scraps.",
        recyclableRatio: 0.95,
      },
      {
        category: "glass",
        estimatedGrams: 4_000,
        actualGrams: 4_000,
        description: "Glass jars and bottles.",
        recyclableRatio: 0.92,
      },
    ],
  },
  {
    key: "dec-requested-3",
    customer: "tanvir",
    operator: "shafiq",
    area: "Bashundhara R/A",
    addressLine: "Block E, Road 11, Bashundhara R/A, Dhaka 1229",
    timeSlot: "MORNING",
    instructions: "Collect from the community mailbox area.",
    target: "REQUESTED",
    daysAgo: 1,
    items: [
      {
        category: "plastic",
        estimatedGrams: 7_500,
        actualGrams: 7_500,
        description: "Bottles and cleaning product containers.",
        recyclableRatio: 0.88,
      },
    ],
  },
  {
    key: "dec-rejected",
    customer: "farhana",
    operator: "primary",
    area: "Mohammadpur",
    addressLine: "House 9, Road 4, Mohammadpur, Dhaka 1207",
    timeSlot: "AFTERNOON",
    instructions: "Items include paint tins from a renovation.",
    target: "REJECTED",
    daysAgo: 6,
    items: [
      {
        category: "metal",
        estimatedGrams: 3_000,
        actualGrams: 3_000,
        description: "Paint tins with dried residue.",
        recyclableRatio: 0.5,
      },
    ],
    rejectReason:
      "Hazardous paint residue is not accepted in the regular metal collection stream.",
  },
  {
    key: "dec-cancelled",
    customer: "mehedi",
    operator: "primary",
    area: "Mirpur",
    addressLine: "House 4, Road 8, Mirpur 2, Dhaka 1216",
    timeSlot: "MORNING",
    instructions: "Pickup from the first-floor balcony stairs.",
    target: "CANCELLED",
    daysAgo: 4,
    items: [
      {
        category: "paper",
        estimatedGrams: 5_000,
        actualGrams: 5_000,
        description: "Old notebooks and cardboard.",
        recyclableRatio: 0.84,
      },
    ],
    cancelReason: "I will be travelling on the selected pickup day.",
  },
];

const demoProvider: PaymentProviderAdapter = {
  id: "sslcommerz",
  label: "SSLCommerz (demo seed)",
  isConfigured: () => true,
  async createCheckout(input) {
    return {
      providerSessionId: `demo-session-${input.tranId}`,
      checkoutUrl: `https://sandbox.example.invalid/checkout/${input.tranId}`,
    };
  },
  async verifyCallback() {
    throw new Error("The demo seed provider cannot verify callbacks.");
  },
  async queryAttempt() {
    throw new Error("The demo seed provider cannot query attempts.");
  },
};

interface DemoAccountDocument extends AuthUserDocument {
  _id: ObjectId;
}

interface DemoAuthAccountDocument {
  _id: ObjectId;
  userId: ObjectId;
  accountId: string;
  providerId: string;
  password: string;
  createdAt: Date;
  updatedAt: Date;
}

interface DemoSeedMarker {
  key: string;
  done: string[];
  requestIds: string[];
  completed: boolean;
  createdAt: Date;
  updatedAt: Date;
  seededAt?: Date;
  seededBy?: string;
  summary?: Record<string, unknown>;
}

export interface DemoSeedResult {
  alreadySeeded: boolean;
  createdRequests: string[];
  skippedRequests: string[];
  catalog: Awaited<ReturnType<typeof seedCatalog>>;
  accounts: {
    email: string;
    role: UserRole;
    created: boolean;
  }[];
  demoPassword: string;
  dashboardSummary: Record<string, unknown>;
}

async function ensureAccount(
  db: Db,
  definition: DemoAccountDefinition,
  passwordHash: string,
): Promise<{ user: AuthUserRecord; created: boolean }> {
  const users = authUserCollection(db);
  const accounts = db.collection<DemoAuthAccountDocument>("account");
  const existing = await users.findOne({ email: definition.email });
  const now = new Date();

  if (existing) {
    const account = await accounts.findOne({
      userId: existing._id,
      providerId: "credential",
    });
    if (!account) {
      await accounts.insertOne({
        _id: new ObjectId(),
        userId: existing._id,
        accountId: existing._id.toString(),
        providerId: "credential",
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      });
    }
    return { user: existing, created: false };
  }

  const userId = new ObjectId();
  const userIdText = userId.toString();
  await users.insertOne({
    _id: userId,
    name: definition.name,
    email: definition.email,
    emailVerified: true,
    image: null,
    phone: definition.phone,
    role: definition.role,
    disabledAt: null,
    mustChangePassword: false,
    createdAt: now,
    updatedAt: now,
  } as DemoAccountDocument);

  await accounts.insertOne({
    _id: new ObjectId(),
    userId,
    accountId: userIdText,
    providerId: "credential",
    password: passwordHash,
    createdAt: now,
    updatedAt: now,
  });

  const inserted = await users.findOne({ _id: userId });
  if (!inserted) throw new Error(`Could not reload demo account ${definition.email}.`);
  return { user: inserted, created: true };
}

async function ensurePrimaryAccount(
  db: Db,
  role: UserRole,
  preferredEmail: string | null,
  passwordHash: string,
): Promise<{ user: AuthUserRecord; created: boolean }> {
  const users = authUserCollection(db);
  const preferred = preferredEmail
    ? await users.findOne({ email: preferredEmail, role })
    : null;
  if (preferred) return { user: preferred, created: false };

  const existing = await users.findOne({
    role,
    disabledAt: null,
  });
  if (existing) return { user: existing, created: false };

  return ensureAccount(db, FALLBACK_ACCOUNTS[role], passwordHash);
}

function activeOrThrow<T extends { active: boolean; deletedAt: Date | null }>(
  records: T[],
  label: string,
): T[] {
  const active = records.filter((record) => record.active && !record.deletedAt);
  if (active.length === 0) throw new Error(`No active ${label} found after catalog seed.`);
  return active;
}

function datePlusDays(base: Date, days: number): string {
  return dhakaDateString(new Date(base.getTime() + days * DAY_MS));
}

function pickupDateForSeed(now: Date): string {
  // Schedule/collection validators require a future Dhaka date during seeding.
  return dhakaDateString(new Date(now.getTime() + 4 * DAY_MS));
}

function collectionDateForSeed(now: Date): string {
  // Collection validators require today or earlier in Dhaka.
  return dhakaDateString(now);
}

function offsetHours(base: Date, hours: number): Date {
  return new Date(base.getTime() + hours * HOUR_MS);
}

const TIMELINE_OFFSETS: Record<string, number> = {
  REQUEST_CREATED: 0,
  REQUEST_APPROVED: 3,
  APPROVED: 3,
  REJECTED: 3,
  CANCELLED: 3,
  PICKUP_SCHEDULED: 6,
  PICKUP_RESCHEDULED: 6,
  WASTE_COLLECTED: 24,
  COLLECTED: 24,
  COLLECTION_UPDATED: 24,
  FINAL_FEE_CONFIRMED: 26,
  FEE_CONFIRMED: 26,
  PAYMENT_COMPLETED: 48,
  RECYCLING_COMPLETED: 54,
  REQUEST_COMPLETED: 72,
  COMPLETED: 72,
};

async function backdateSeededRequest(params: {
  requestId: string;
  spec: SeedRequestSpec;
  now: Date;
}): Promise<Date> {
  const { requestId, spec, now } = params;
  const requestObjectId = new ObjectId(requestId);
  const record = await CollectionRequestModel.findById(requestObjectId).lean();
  if (!record) throw new Error(`Seeded request ${requestId} disappeared.`);

  // Anchor each row in a realistic sequence while keeping every timestamp in
  // the past (base is 10 hours before "now" for today's rows).
  const base = new Date(now.getTime() - spec.daysAgo * DAY_MS - 10 * HOUR_MS);
  const created = base;
  const assigned = offsetHours(base, 3);
  const scheduled = offsetHours(base, 6);
  const collected = offsetHours(base, 24);
  const feeConfirmed = offsetHours(base, 26);
  const paid = offsetHours(base, 48);
  const recycled = offsetHours(base, 54);
  const completed = offsetHours(base, 72);

  const finalAtByStatus: Partial<Record<RequestStatus, Date>> = {
    REQUESTED: created,
    APPROVED: assigned,
    REJECTED: assigned,
    CANCELLED: assigned,
    SCHEDULED: scheduled,
    COLLECTED: collected,
    AWAITING_PAYMENT: feeConfirmed,
    PAID: paid,
    COMPLETED: completed,
  };
  const finalAt = finalAtByStatus[record.status] ?? created;
  const preferredDate = datePlusDays(base, 2);
  const scheduleDate = datePlusDays(base, 2);

  const seenTimelineTypes = new Map<string, number>();
  const timeline = (record.timeline ?? []).map((entry) => {
    const occurrence = seenTimelineTypes.get(entry.type) ?? 0;
    seenTimelineTypes.set(entry.type, occurrence + 1);
    const baseOffset = TIMELINE_OFFSETS[entry.type] ?? 0;
    // Multiple processed items share the same timeline type; spread them out.
    const extraMinutes =
      entry.type === "RECYCLING_COMPLETED" ? occurrence * 12 : occurrence * 2;
    return {
      ...entry,
      at: new Date(base.getTime() + baseOffset * HOUR_MS + extraMinutes * 60_000),
    };
  });

  const processedIndex = new Map<string, number>();
  const items = record.items.map((item) => {
    if (item.processingStatus !== "PROCESSED") return item;
    const index = processedIndex.get("count") ?? 0;
    processedIndex.set("count", index + 1);
    return {
      ...item,
      processedAt: new Date(recycled.getTime() + index * 12 * 60_000),
    };
  });

  const set: Record<string, unknown> = {
    "pickup.preferredDate": preferredDate,
    createdAt: created,
    updatedAt: finalAt,
    timeline,
    items,
  };

  if (
    record.status === "APPROVED" ||
    record.status === "SCHEDULED" ||
    record.status === "COLLECTED" ||
    record.status === "AWAITING_PAYMENT" ||
    record.status === "PAID" ||
    record.status === "COMPLETED"
  ) {
    set.assignedAt = assigned;
  }
  if (record.schedule) {
    set["schedule.pickupDate"] = scheduleDate;
    set["schedule.scheduledAt"] = scheduled;
    set["schedule.updatedAt"] = scheduled;
  }
  if (record.collection) {
    set["collection.collectedAt"] = collected;
  }
  if (record.status === "AWAITING_PAYMENT" || record.status === "PAID" || record.status === "COMPLETED") {
    set.finalFeePoisha = record.finalFeePoisha ?? null;
  }
  if (record.status === "PAID" || record.status === "COMPLETED") {
    set.paidAt = paid;
  }
  if (record.status === "COMPLETED") {
    set.completedAt = completed;
  }
  if (record.status === "REJECTED") {
    set.rejectedAt = assigned;
  }
  if (record.cancellation) {
    set["cancellation.at"] = assigned;
  }

  await CollectionRequestModel.collection.updateOne(
    { _id: requestObjectId },
    { $set: set },
  );

  if (record.status === "PAID" || record.status === "COMPLETED") {
    const payment = await PaymentModel.findOne({
      request: requestObjectId,
      status: "SUCCESS",
    }).lean<WithId<PaymentDocument> | null>();
    if (payment) {
      const payTimeline: PaymentTimelineEntry[] = (payment.timeline ?? []).map(
        (entry) => {
          let at = offsetHours(base, 48);
          if (entry.type === "CREATED") at = offsetHours(base, 48 - 1 / 3);
          if (entry.type === "CHECKOUT_OPENED") at = offsetHours(base, 48 - 1 / 6);
          return { ...entry, at };
        },
      );
      await PaymentModel.collection.updateOne(
        { _id: payment._id },
        {
          $set: {
            createdAt: offsetHours(base, 48 - 1 / 3),
            updatedAt: offsetHours(base, 48),
            verifiedAt: offsetHours(base, 48),
            timeline: payTimeline,
          },
        },
      );
    }
  }

  // Align notifications for this request with the shifted workflow timeline.
  await NotificationModel.collection.updateMany(
    { link: { $regex: `${requestId}$` } },
    { $set: { createdAt: finalAt, updatedAt: finalAt } },
  );
  if (spec.daysAgo > 14) {
    await NotificationModel.collection.updateMany(
      { link: { $regex: `${requestId}$` } },
      { $set: { readAt: new Date(finalAt.getTime() + 2 * HOUR_MS) } },
    );
  }

  return finalAt;
}

async function seedSingleRequest(params: {
  spec: SeedRequestSpec;
  index: number;
  adminId: string;
  customers: Record<CustomerKey, { user: AuthUserRecord; me: MeResponse }>;
  operators: Record<OperatorKey, { user: AuthUserRecord; me: MeResponse }>;
  categories: Map<
    string,
    { _id: ObjectId; name: string; slug: string }
  >;
  areas: Map<string, { _id: ObjectId; name: string; city: string }>;
  centers: { _id: ObjectId; name: string; address: string }[];
  now: Date;
}): Promise<{ id: string; requestNumber: string; status: RequestStatus }> {
  const {
    spec,
    index,
    adminId,
    customers,
    operators,
    categories,
    areas,
    centers,
    now,
  } = params;
  const customer = customers[spec.customer];
  const operator = operators[spec.operator];
  const area =
    areas.get(`${spec.area}::Dhaka`) ?? areas.get(spec.area);
  if (!area) throw new Error(`Seed area "${spec.area}" is not available.`);

  const preparedItems = spec.items.map((item) => {
    const category = categories.get(item.category);
    if (!category) {
      throw new Error(`Seed category "${item.category}" is not available.`);
    }
    return { spec: item, category };
  });

  const created = await createCustomerRequest({
    customer: customer.me,
    data: {
      items: preparedItems.map(({ spec: item, category }) => ({
        categoryId: category._id.toString(),
        estimatedGrams: item.estimatedGrams,
        description: item.description,
        wasteImageUploadId: undefined,
      })),
      serviceAreaId: area._id.toString(),
      addressLine: spec.addressLine,
      preferredDate: pickupDateForSeed(now),
      preferredTimeSlot: spec.timeSlot,
      instructions: spec.instructions,
    },
  });
  const requestId = created.id;

  if (spec.target === "REQUESTED") {
    return {
      id: requestId,
      requestNumber: created.requestNumber,
      status: "REQUESTED",
    };
  }

  if (spec.target === "REJECTED") {
    await rejectAdminRequest({
      actorId: adminId,
      requestId,
      data: {
        reason:
          spec.rejectReason ??
          "This request does not meet the current collection guidelines.",
      },
    });
    return {
      id: requestId,
      requestNumber: created.requestNumber,
      status: "REJECTED",
    };
  }

  if (spec.target === "CANCELLED") {
    await cancelCustomerRequest({
      customer: customer.me,
      requestId,
      data: {
        reason: spec.cancelReason ?? "The selected pickup time no longer works.",
      },
    });
    return {
      id: requestId,
      requestNumber: created.requestNumber,
      status: "CANCELLED",
    };
  }

  await approveAdminRequest({
    actorId: adminId,
    requestId,
    data: { operatorId: operator.user._id.toString() },
  });
  if (spec.target === "APPROVED") {
    return {
      id: requestId,
      requestNumber: created.requestNumber,
      status: "APPROVED",
    };
  }

  const scheduled = await scheduleOperatorRequest({
    operator: operator.me,
    requestId,
    data: {
      pickupDate: pickupDateForSeed(now),
      timeSlot: spec.timeSlot,
    },
  });
  if (spec.target === "SCHEDULED") {
    return {
      id: requestId,
      requestNumber: scheduled.requestNumber,
      status: "SCHEDULED",
    };
  }

  const detail = await getOperatorRequestDetail(operator.me.id, requestId);
  const actualByItemId = new Map<string, number>();
  detail.items.forEach((item, itemIndex) => {
    const itemSpec = spec.items[itemIndex];
    if (!itemSpec) {
      throw new Error(`Seed item mismatch while collecting ${spec.key}.`);
    }
    actualByItemId.set(item.id, itemSpec.actualGrams);
  });

  await recordOperatorCollection({
    operator: operator.me,
    requestId,
    data: {
      items: detail.items.map((item) => ({
        itemId: item.id,
        actualGrams: actualByItemId.get(item.id) as number,
      })),
      collectedDate: collectionDateForSeed(now),
      notes: "Weighed, photographed and checked at the curb.",
    },
  });
  if (spec.target === "COLLECTED") {
    return {
      id: requestId,
      requestNumber: detail.requestNumber,
      status: "COLLECTED",
    };
  }

  await confirmOperatorFinalFee({ operator: operator.me, requestId });
  if (spec.target === "AWAITING_PAYMENT") {
    return {
      id: requestId,
      requestNumber: detail.requestNumber,
      status: "AWAITING_PAYMENT",
    };
  }

  const checkout = await createCustomerPayment({
    customer: customer.me,
    requestId,
    provider: demoProvider,
    now,
  });
  const attempt = await PaymentModel.findById(checkout.id).lean<
    WithId<PaymentDocument> | null
  >();
  if (!attempt) throw new Error(`Payment attempt for ${spec.key} was not found.`);

  const providerOutcome: VerifiedProviderOutcome = {
    outcome: "SUCCESS",
    tranId: attempt.tranId,
    amountPoisha: attempt.amountPoisha,
    currency: attempt.currency,
    providerStatus: "VALID",
    providerMethod: spec.paymentMethod ?? "bKash",
    validationId: `demo-validation-${spec.key}-${index + 1}`,
    providerBankTranId: `DEMOBANK${String(index + 1).padStart(4, "0")}`,
    failureCode: null,
  };
  const applied = await applyVerifiedOutcome(attempt, providerOutcome, now);
  if (applied.attempt.status !== "SUCCESS" || !applied.requestPaid) {
    throw new Error(
      `Payment for ${spec.key} was not applied cleanly (${applied.outcome}).`,
    );
  }
  if (spec.target === "PAID") {
    return {
      id: requestId,
      requestNumber: detail.requestNumber,
      status: "PAID",
    };
  }

  const recyclingDetail = await getOperatorRequestDetail(operator.me.id, requestId);
  for (let itemIndex = 0; itemIndex < recyclingDetail.items.length; itemIndex += 1) {
    const item = recyclingDetail.items[itemIndex];
    const itemSpec = spec.items[itemIndex];
    if (!item || !itemSpec || item.actualGrams === null) {
      throw new Error(`Missing collected weight while recycling ${spec.key}.`);
    }
    const recyclableGrams = Math.round(
      item.actualGrams * itemSpec.recyclableRatio,
    );
    const nonRecyclableGrams = item.actualGrams - recyclableGrams;
    const center = centers[(index + itemIndex) % centers.length];
    if (!center) throw new Error("No active recycling center available.");
    await saveOperatorItemRecycling({
      operator: operator.me,
      requestId,
      itemId: item.id,
      data: {
        recyclableGrams,
        nonRecyclableGrams,
        recyclingCenterId: center._id.toString(),
        processingNotes: `Sorted, weighed and dispatched from ${center.name}.`,
      },
    });
  }
  await completeOperatorRequest({ operator: operator.me, requestId });

  return {
    id: requestId,
    requestNumber: detail.requestNumber,
    status: "COMPLETED",
  };
}

async function buildDashboardSummary(params: {
  primaryCustomerId: string;
  primaryOperatorId: string;
}): Promise<Record<string, unknown>> {
  const { getAdminDashboard, getCustomerDashboard, getOperatorDashboard } =
    await import("./analytics.js");
  const [admin, customer, operator] = await Promise.all([
    getAdminDashboard(),
    getCustomerDashboard(params.primaryCustomerId),
    getOperatorDashboard(params.primaryOperatorId),
  ]);
  return {
    admin: {
      cards: admin.cards,
      statusDistribution: admin.statusDistribution,
      monthlyRequests: admin.monthlyRequests.map((row) => ({
        month: row.month,
        count: row.count,
      })),
      monthlyRevenue: admin.monthlyRevenue.map((row) => ({
        month: row.month,
        amountPoisha: row.amountPoisha,
      })),
      areaCount: admin.areaWise.length,
      centerCount: admin.centerPerformance.length,
      categoryCount: admin.categoryDistribution.length,
    },
    customer: {
      cards: customer.cards,
      recentRequestCount: customer.recentRequests.length,
    },
    operator: {
      cards: operator.cards,
      categoryCount: operator.categoryDistribution.length,
    },
  };
}

export async function seedDemoData(params: {
  log?: (message: string) => void;
} = {}): Promise<DemoSeedResult> {
  const log = params.log ?? (() => {});
  const db = getDatabase();
  const markers = db.collection<DemoSeedMarker>("demoseeds");
  const now = new Date();
  let marker = await markers.findOne({ key: DEMO_SEED_KEY });

  if (marker?.completed) {
    log("Demo data was already seeded; nothing new was written.");
    const summary =
      (marker.summary as Record<string, unknown> | undefined) ?? {};
    return {
      alreadySeeded: true,
      createdRequests: [],
      skippedRequests: [...SEED_REQUESTS.map((spec) => spec.key)],
      catalog: {
        categories: { created: 0, updated: 0, unchanged: 0, total: 0 },
        areas: { created: 0, updated: 0, unchanged: 0, total: 0 },
        centers: { created: 0, updated: 0, unchanged: 0, total: 0 },
      },
      accounts: [],
      demoPassword: DEMO_ACCOUNT_PASSWORD,
      dashboardSummary: summary,
    };
  }

  if (!marker) {
    const created = await markers.insertOne({
      key: DEMO_SEED_KEY,
      done: [],
      requestIds: [],
      completed: false,
      createdAt: now,
      updatedAt: now,
    });
    marker = await markers.findOne({ _id: created.insertedId });
    if (!marker) throw new Error("Could not create the demo seed marker.");
  }

  const done = new Set(marker.done ?? []);
  log("Seeding catalog...");
  const catalog = await seedCatalog();
  log(
    `Catalog ready: ${catalog.categories.total} categories, ${catalog.areas.total} areas, ${catalog.centers.total} centers.`,
  );

  const [categoriesRaw, areasRaw, centersRaw] = await Promise.all([
    WasteCategoryModel.find({ deletedAt: null }).lean(),
    ServiceAreaModel.find({ deletedAt: null }).lean(),
    RecyclingCenterModel.find({ deletedAt: null }).lean(),
  ]);
  const activeCategories = activeOrThrow(categoriesRaw, "waste category");
  const activeAreas = activeOrThrow(areasRaw, "service area");
  const activeCenters = activeOrThrow(centersRaw, "recycling center");

  const categories = new Map(
    activeCategories.map((category) => [
      category.slug,
      {
        _id: category._id,
        name: category.name,
        slug: category.slug,
      },
    ]),
  );
  const areas = new Map(
    activeAreas.map((area) => [
      `${area.name}::${area.city}`,
      { _id: area._id, name: area.name, city: area.city },
    ]),
  );
  const centers = activeCenters.map((center) => ({
    _id: center._id,
    name: center.name,
    address: center.address,
  }));

  const passwordHash = await hashPassword(DEMO_ACCOUNT_PASSWORD);
  const accountResults: DemoSeedResult["accounts"] = [];

  const adminAccount = await ensurePrimaryAccount(
    db,
    "admin",
    "admin@gmail.com",
    passwordHash,
  );
  accountResults.push({
    email: adminAccount.user.email,
    role: "admin",
    created: adminAccount.created,
  });

  const primaryCustomerAccount = await ensurePrimaryAccount(
    db,
    "customer",
    "customer@gmail.com",
    passwordHash,
  );
  accountResults.push({
    email: primaryCustomerAccount.user.email,
    role: "customer",
    created: primaryCustomerAccount.created,
  });

  const primaryOperatorAccount = await ensurePrimaryAccount(
    db,
    "operator",
    "itsakashbatash@gmail.com",
    passwordHash,
  );
  accountResults.push({
    email: primaryOperatorAccount.user.email,
    role: "operator",
    created: primaryOperatorAccount.created,
  });

  const customers: Partial<
    Record<CustomerKey, { user: AuthUserRecord; me: MeResponse }>
  > = {
    primary: {
      user: primaryCustomerAccount.user,
      me: toMeResponse(primaryCustomerAccount.user, "customer", true),
    },
  };
  const operators: Partial<
    Record<OperatorKey, { user: AuthUserRecord; me: MeResponse }>
  > = {
    primary: {
      user: primaryOperatorAccount.user,
      me: toMeResponse(primaryOperatorAccount.user, "operator", true),
    },
  };

  for (const definition of DEMO_ACCOUNTS) {
    const ensured = await ensureAccount(db, definition, passwordHash);
    accountResults.push({
      email: definition.email,
      role: definition.role,
      created: ensured.created,
    });
    if (definition.role === "customer") {
      customers[definition.key as CustomerKey] = {
        user: ensured.user,
        me: toMeResponse(ensured.user, "customer", true),
      };
    } else if (definition.role === "operator") {
      operators[definition.key as OperatorKey] = {
        user: ensured.user,
        me: toMeResponse(ensured.user, "operator", true),
      };
    }
  }

  const adminId = adminAccount.user._id.toString();
  const completeCustomers = customers as Record<
    CustomerKey,
    { user: AuthUserRecord; me: MeResponse }
  >;
  const completeOperators = operators as Record<
    OperatorKey,
    { user: AuthUserRecord; me: MeResponse }
  >;

  const createdRequests: string[] = [];
  const skippedRequests: string[] = [];

  for (const [index, spec] of SEED_REQUESTS.entries()) {
    if (done.has(spec.key)) {
      skippedRequests.push(spec.key);
      log(`Skipping ${spec.key} (already seeded).`);
      continue;
    }
    log(
      `Creating ${spec.key}: ${spec.target.toLowerCase()} for ${spec.customer} → ${spec.operator}...`,
    );
    const seeded = await seedSingleRequest({
      spec,
      index,
      adminId,
      customers: completeCustomers,
      operators: completeOperators,
      categories,
      areas,
      centers,
      now,
    });
    await backdateSeededRequest({ requestId: seeded.id, spec, now });
    done.add(spec.key);
    createdRequests.push(seeded.id);
    await markers.updateOne(
      { key: DEMO_SEED_KEY },
      {
        $addToSet: { done: spec.key, requestIds: seeded.id },
        $set: { updatedAt: new Date() },
      },
    );
    log(`  -> ${seeded.requestNumber} (${seeded.status})`);
  }

  const dashboardSummary = await buildDashboardSummary({
    primaryCustomerId: primaryCustomerAccount.user._id.toString(),
    primaryOperatorId: primaryOperatorAccount.user._id.toString(),
  });
  const seededAt = new Date();
  await markers.updateOne(
    { key: DEMO_SEED_KEY },
    {
      $set: {
        completed: true,
        seededAt,
        updatedAt: seededAt,
        summary: dashboardSummary,
      },
    },
  );

  return {
    alreadySeeded: false,
    createdRequests,
    skippedRequests,
    catalog,
    accounts: accountResults,
    demoPassword: DEMO_ACCOUNT_PASSWORD,
    dashboardSummary,
  };
}
