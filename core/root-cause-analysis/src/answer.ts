import { z } from "zod";

/**
 * What the model is asked to answer with. It is data until `checkAnswer` has been over it: the model
 * proposes and the platform checks. A quote is the model's claim that the material says something, and
 * a claim is only worth what finding it in the material is worth.
 */
export const answerSchema = z.object({
  verdict: z.enum(["diagnosed", "insufficient_evidence"]),
  hypotheses: z
    .array(
      z.object({
        /** The path of the file that holds the cause, as it was given. */
        file: z.string().min(1).max(200),
        /** What is wrong there, and how that makes the finding happen. */
        explanation: z.string().min(1).max(800),
        /** How sure the model is, 0 to 1. The platform can lower it and never raises it. */
        confidence: z.number().min(0).max(1),
        evidence: z
          .array(
            z.object({
              /** `finding`, `report`, or the path of a file. */
              source: z.string().min(1).max(200),
              /** Copied exactly from that source. */
              quote: z.string().min(1).max(300),
            }),
          )
          .min(1)
          .max(4),
      }),
    )
    .max(3),
  /** For `insufficient_evidence`: what would be needed to say. */
  missing: z.string().max(400),
});

export type Answer = z.infer<typeof answerSchema>;
