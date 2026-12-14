### Changed
- On a Linux or macOS PC with no herdr and no earlier Ovis plugin, the one-line installer now runs Ovis
  on herdr-core instead of installing herdr: the herdr-core already there (the Herdr app's included),
  or herdr-core 0.1.23 installed into `~/.local/bin`, pinned and checked against its SHA-256. The Herdr
  app with no answering herdr-core keeps herdr and never makes it download one. On supported releases
  the installer's own first start, before any service, has the server save herdr-core as Settings >
  Runtime's choice, which Settings changes, so it no longer locks the runtime with `OVIS_RUNTIME`; one
  an earlier install wrote is left as it is. A PC set up this way stays on herdr-core when herdr shows
  up later: herdr's traces are the fresh-install rule. `--no-service` now also holds on
  herdr-core: Ovis starts once and no service is set up.
- A PC where Ovis ran as a herdr plugin now keeps herdr, with the installer and when Ovis picks the
  runtime by itself, even where a herdr-core answers; Settings > Runtime switches to herdr-core. A PC
  that already has herdr keeps it, and Windows is unchanged.
- Ovis started on a PC with no herdr and no earlier plugin now picks herdr-core by itself when one
  answers, as Settings > Runtime's default says.
