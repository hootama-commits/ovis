### Fixed
- A managed Ovis (started by the herdr plugin or as a service) no longer makes its update folder or
  its launcher's lock in a state folder the server will refuse: the launcher and the supervisor
  check the folder first and stop with the reason and what to change when the folder is a link,
  belongs to another account, is spelled with a `..`, or another Ovis serving herdr-core holds it.
