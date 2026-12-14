### Fixed
- A write the agent host may already have run is never reported as safe to send again. `@ovis/sdk`
  reports `delivery_unknown`, or an unavailable reply marked `prior_effect`, as `outcome_unknown` and
  not retryable, so `ovis sdk` and `ovis mcp` tell the caller to read the thread first. The host now
  marks a write the agent host failed after taking it, and a write whose link failed mid-call, that way.
