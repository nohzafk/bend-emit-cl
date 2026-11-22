# Parameter demand on the value phase

In [`src/pass/strict.ts`](../src/pass/strict.ts), `always` tests whether every path through a value body demands a variable. `unreadOnSomePath` iterates over definitions to find which parameters can go unread. At a call or jump the analysis uses the target's demand information. The [sink pass](../src/pass/sink.ts) uses the result to find computed arguments it can put at their use inside a small helper's body.

The language boundary is in the [README's Scope & Constraints](../README.md#scope--constraints): arguments are values, and expressions that control does not reach are not computed.
