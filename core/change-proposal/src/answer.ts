import { z } from "zod";

/**
 * What the model is asked to answer with. It is data until `checkProposal` has been over it: the model
 * proposes and the platform checks. The size bounds here are only the ones that nothing sensible
 * exceeds, and an answer past them fails as an answer that is not the shape asked for. The limits that
 * a proposal is held to are in the check, where going over one is a reason that can be counted.
 */
export const proposalSchema = z.object({
  verdict: z.enum(["proposed", "cannot_propose"]),
  /** What the change does, in a sentence or two. */
  summary: z.string().max(600),
  edits: z
    .array(
      z.object({
        /** The path of the file to change, as it was given. */
        file: z.string().min(1).max(200),
        /** Copied exactly from that file, where it must occur once. */
        find: z.string().min(1).max(8_000),
        /** What takes its place. Nothing is a deletion. */
        replace: z.string().max(8_000),
      }),
    )
    .max(10),
  /** For `cannot_propose`: why. */
  reason: z.string().max(400),
});

export type ProposalAnswer = z.infer<typeof proposalSchema>;
