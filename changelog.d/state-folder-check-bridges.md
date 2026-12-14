### Fixed
- SSH and machine bridges, the machine profile and the fleet preview no longer write into a state
  folder that is a link, belongs to another account, or another Ovis serving herdr-core holds; a
  server also leaves the install's other state folder alone when it is such a folder, and says why.
