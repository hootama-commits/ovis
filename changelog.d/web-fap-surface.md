### Added
- Lazy-loaded FAP agent link thread surface (`FapThreadView`), thread directory and stream hooks
  (`useFapThreads` and `useFapThread`), and URL-driven activation (`?fap=1` / `?fap_thread=...`)
  that keep ordinary terminal and chat views free of eager agent-link loading and sockets.
- V2 event timeline rendering (messages, streaming chunks, tool calls, plans, usage, subagent
  cancellation, and interactive approval cards), model and reasoning pickers, composer with
  optimistic interrupt, and read-only watch mode presentation.

### Fixed
- Abort mid-handshake FAP sockets immediately on unmount without probing or caching `not_offered`,
  preserve composer drafts when message sends fail, reuse `useAddressBar` for `popstate` handling,
  and keep cold replay of historical thread failures silent without browser notifications or alerts.
