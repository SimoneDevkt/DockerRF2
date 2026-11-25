# Status and roadmap

## Working and verified

Verified in Docker (Wine 5.0, dedicated server build 1134) with real game clients joining from other
networks, unless noted:

- Headless server (`+ui=NONE`, no X display) through the rf2hook DLL: event loading, end-of-weekend
  rotation, clean shutdown.
- Track meshes not loaded (~515 MB instead of ~807 MB per server), driven on with a real client.
- Event wizard: server mod generated without MAS2, profile options written, server started. Clients
  download the generated mod and join.
- Steam Workshop (anonymous steamcmd) and uploads from the browser (`.rfcmp`, `.rfmod`, `.zip`, `.7z`).
- Live timing, server chat, drivers' chat (from the trace file), next session, restarts, kick and ban.
- Results, advanced options, content removal, CPU/RAM figures, English/Italian interface.
- Server update check and update with steamcmd (only an "already up to date" update so far).
- Two servers running at the same time in one container, both listed on Steam.
- A brand-new installation (empty volume): first server created automatically, profile created on the
  first event, server running in about two minutes.

## Not verified yet

- Moving a driver in the starting grid (`move_up`/`move_down` in the DLL control channel): the
  direction of each command still has to be checked with drivers connected, then it can be added to
  the Live tab.
- Two servers in one container **with drivers** on both.
- Uploading a `.rar` archive (7-Zip with the RAR codec is installed).
- A server update that installs a new executable build (the DLL would need that build in its table).

## Known limitations

- **Supported build**: the DLL only modifies build 1134. With another build the manager refuses to
  start the server headless; adding a build means finding the same functions again (the tools in
  `headless/tools/` help) and adding an entry to the `BUILDS` table in `rf2hook.c` and to
  `HOOK_BUILDS` in `manager/src/headless.js`.
- **Flags, penalties, disqualifications, "straight to race", weather during a session**: the dedicated
  server's window has no such commands and the WebUI commands are ignored, so they are not available.
- **Memory at each event reload**: the dedicated server keeps the previous scene in memory (~200 MB per
  weekend with the mesh filter). Restarting the server between race nights avoids it.
- "Server disconnection from network detected" appears in the server log every second: rF2's
  connectivity test fails (seen with Docker Desktop on Windows). Servers are still listed and joinable.
- The Workshop catalog lists the official items collected when the catalog was built; other items can
  be added by ID or link.

## Ideas

- Grid editing in the Live tab, once verified.
- Public read-only page with live standings and results to share with drivers.
- Flags and penalties through a plugin (e.g. the rF2 shared memory plugin's experimental input queues)
  or through the DLL.
- Workshop: automatic update before starting, a more complete catalog.
- Reduce the remaining ~515 MB per server (JVM, executable statics, structures allocated while loading
  the event).
