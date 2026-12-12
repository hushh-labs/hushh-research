/** Owner-scoped activity API filters; the UI retains private text in memory. */
export type FeedActivityQuery = {
    query?: string;
    scope?: string | null;
    persona?: "investor" | "ria";
    person?: string;
    person_ref?: string | null;
    agent?: string | null;
    from_at?: string | null;
    before_at?: string | null;
    cursor?: string | null;
    limit?: number;
    /** Opt-in proof semantics; old clients keep their existing search contract. */
    attention_proof?: boolean;
};
