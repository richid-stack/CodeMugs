import { randomUUID } from "node:crypto";
import {
  createMockProvider,
  createModelGateway,
  permitClasses,
  unlimitedBudget,
  type DataClass,
  type MockStep,
} from "@codemugs/model-gateway";
import type { Answer } from "./answer.js";
import type { InvestigationInput } from "./input.js";

/** For tests only: a small made-up shop file, a finding and a gateway with a scripted provider. */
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

export const INPUT: InvestigationInput = {
  finding: {
    detector: "duplicate-orders",
    details: { customerId: "c-17", idempotencyKey: "k-9", orders: 2 },
  },
  report: "I was charged twice for the same mug.",
  files: [
    { path: "src/orders.ts", content: ORDERS },
    { path: "src/pricing.ts", content: PRICING },
  ],
};

export const GOOD: Answer = {
  verdict: "diagnosed",
  hypotheses: [
    {
      file: "src/orders.ts",
      explanation: "The promise is stored under one key and looked up under another.",
      confidence: 0.9,
      evidence: [
        { source: "src/orders.ts", quote: "this.#byKey.get(request.idempotencyKey)" },
        { source: "finding", quote: '"idempotencyKey": "k-9"' },
      ],
    },
  ],
  missing: "",
};

export function setup(steps: readonly MockStep[], classes: Iterable<DataClass> = ALL) {
  const provider = createMockProvider({ steps });
  const gateway = createModelGateway({
    providers: [provider],
    policy: permitClasses(classes),
    budget: unlimitedBudget(),
  });
  return { provider, gateway, context: { organisationId: randomUUID() } };
}

export const ALL: readonly DataClass[] = ["telemetry", "customer_communications", "source_code"];
