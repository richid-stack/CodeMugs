import { randomUUID } from "node:crypto";
import {
  createMockProvider,
  createModelGateway,
  permitClasses,
  unlimitedBudget,
  type DataClass,
  type MockStep,
} from "@codemugs/model-gateway";
import type { ProposalAnswer } from "./answer.js";
import type { ProposalInput } from "./input.js";

/** For tests only: a small made-up shop file with a fault, a finding and a gateway with a scripted provider. */
export const ORDERS = [
  "export class Orders {",
  "  #byKey = new Map<string, Promise<Order>>();",
  "  async createOrder(customerId: string, request: Request): Promise<Order> {",
  "    const key = `${customerId}:${request.idempotencyKey}`;",
  "    const earlier = this.#byKey.get(request.idempotencyKey);",
  "    if (earlier !== undefined) return earlier;",
  "    const made = this.#make(request);",
  "    this.#byKey.set(key, made);",
  "    return made;",
  "  }",
  "}",
].join("\n");

export const PRICING = ["export function total(lines: Line[]): number {", "  return 0;", "}"].join(
  "\n",
);

export const ORDERS_TEST = [
  'import { Orders } from "./orders.js";',
  'it("does not make an order twice", () => {});',
].join("\n");

export const INPUT: ProposalInput = {
  finding: {
    detector: "duplicate-orders",
    details: { customerId: "c-17", idempotencyKey: "k-9", orders: 2 },
  },
  diagnosis: {
    file: "src/orders.ts",
    explanation: "The promise is stored under one key and looked up under another.",
    dataClass: "customer_communications",
  },
  files: [
    { path: "src/orders.ts", content: ORDERS },
    { path: "src/pricing.ts", content: PRICING },
    { path: "src/orders.test.ts", content: ORDERS_TEST },
  ],
};

export const GOOD: ProposalAnswer = {
  verdict: "proposed",
  summary: "Looks the promise up under the key that it is stored under.",
  edits: [
    {
      file: "src/orders.ts",
      find: "this.#byKey.get(request.idempotencyKey)",
      replace: "this.#byKey.get(key)",
    },
  ],
  reason: "",
};

export const FIXED_ORDERS = ORDERS.replace(
  "this.#byKey.get(request.idempotencyKey)",
  "this.#byKey.get(key)",
);

export const ALL: readonly DataClass[] = ["telemetry", "customer_communications", "source_code"];

export function setup(steps: readonly MockStep[], classes: Iterable<DataClass> = ALL) {
  const provider = createMockProvider({ steps });
  const gateway = createModelGateway({
    providers: [provider],
    policy: permitClasses(classes),
    budget: unlimitedBudget(),
  });
  return { provider, gateway, context: { organisationId: randomUUID() } };
}
