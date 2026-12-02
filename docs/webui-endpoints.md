# rFactor 2 WebUI — REST endpoints

Rebuilt statically from the JAX-RS annotations of `Bin/Bundles/net.rfactor2.*.jar` and
`Bin/rFactor2.jar` of the dedicated server (build 1131; the API is the same in 1134). Only part of it
has been tried on a running server: see [technical-notes.md](technical-notes.md#webui-rest-api).
Most endpoints serve the game client UI and do nothing useful on a dedicated server.

The real prefix is `/rest` + the path below (e.g. `/rest/watch/standings`); navigation endpoints have
no prefix (`/navigation/...`). Format: method, path, parameters, return type, `[Java method]`.

## public class net.rfactor2.app.event.EventRest  app=`event`

- **PUT** `/event/replaymonitor/{state}` (path:state) -> `void` _[setReplayMonitor]_

## public class net.rfactor2.app.garage.GarageRest  app=`garage`

- **GET** `/garage/test`  -> `java.util.List<net.rfactor2.garage.Modification>` _[getModificationValues]_
- **GET** `/garage/summary`  -> `net.rfactor2.app.garage.SetupSummary` _[getSummary]_
- **GET** `/garage/fuel`  -> `net.rfactor2.app.garage.Settings` _[getFuelSettings]_
- **GET** `/garage/showOnlyRelevantSetups`  -> `boolean` _[getShowOnlyRelevantSetups]_
- **POST** `/garage/showOnlyRelevantSetups`  -> `void` _[setShowOnlyRelevantSetups]_
- **GET** `/garage/gears`  -> `net.rfactor2.app.garage.GearSettings` _[getGearSettings]_
- **GET** `/garage/tires`  -> `net.rfactor2.app.garage.Settings` _[getTireSettings]_
- **GET** `/garage/tireinfo`  -> `net.rfactor2.garage.WheelInfo` _[getWheelInfo]_
- **GET** `/garage/brakeinfo`  -> `net.rfactor2.garage.BrakeInfo` _[getBrakeInfo]_
- **GET** `/garage/brakes`  -> `net.rfactor2.app.garage.Settings` _[getBrakeSettings]_
- **GET** `/garage/chassis`  -> `net.rfactor2.app.garage.Settings` _[getChassisSettings]_
- **GET** `/garage/suspension`  -> `net.rfactor2.app.garage.Settings` _[getSuspensionSettings]_
- **GET** `/garage/aerodynamics`  -> `net.rfactor2.app.garage.Settings` _[getAerodynamicsSettings]_
- **GET** `/garage/drivetrain`  -> `net.rfactor2.app.garage.Settings` _[getDrivetrainSettings]_
- **GET** `/garage/electronics`  -> `net.rfactor2.app.garage.Settings` _[getElectronicsSettings]_
- **POST** `/garage/{key}` (path:key) -> `void` _[updateSetting]_
- **PUT** `/garage`  -> `void` _[updateGarageConfiguration]_
- **POST** `/garage/refreshsetups`  -> `void` _[refreshSetups]_
- **GET** `/garage/isrefreshinprogress`  -> `boolean` _[isRefreshInProgress]_
- **GET** `/garage/setup`  -> `java.util.List<net.rfactor2.garage.Setup>` _[listSetups]_
- **PUT** `/garage/setup`  -> `void` _[setSetup]_
- **PUT** `/garage/setuprawdata`  -> `javax.ws.rs.core.Response` _[setSetupRawData]_
- **POST** `/garage/setup`  -> `void` _[saveSetup]_
- **DELETE** `/garage/setup/{setup: .+}` (path:setup) -> `void` _[deleteSetup]_
- **POST** `/garage/setup/default`  -> `void` _[markSetupAsDefault]_
- **POST** `/garage/setup/compare`  -> `void` _[setComparisonSetup]_
- **GET** `/garage/setup/notes/{setupName}` (path:setupName) -> `java.lang.String` _[getGarageSetupNotes]_
- **POST** `/garage/setup/notes`  -> `void` _[setGarageSetupNotes]_
- **POST** `/garage/drive`  -> `void` _[drive]_
- **POST** `/garage/toRaceMenu`  -> `void` _[toRaceMenu]_
- **POST** `/garage/clearVehicleCache`  -> `void` _[clearVehicleCache]_
- **POST** `/garage/initVehicleCache`  -> `void` _[initVehicle]_
- **GET** `/garage/currentTrackFolder`  -> `java.lang.String` _[currentTrackFolder]_
- **POST** `/garage/setup/sharesetup`  -> `void` _[shareSetup]_
- **POST** `/garage/setup/copysetup`  -> `void` _[copySetup]_

## public class net.rfactor2.app.materialeditor.MaterialEditorRest  app=`materialeditor`

- **GET** `/materialeditor/list`  -> `java.util.List<net.rfactor2.materialeditor.MaterialOverview>` _[getMaterialList]_
- **GET** `/materialeditor/{materialId}` (path:materialId) -> `java.lang.String` _[getMaterialDetails]_
- **GET** `/materialeditor/download/{materialId}` (path:materialId) -> `java.lang.String` _[getMaterialSettings]_
- **PUT** `/materialeditor/{materialId}` (path:materialId) -> `void` _[setMaterialDetails]_
- **GET** `/materialeditor/{materialId}/{textureId}` (path:materialId, path:textureId, query:thumbSize) -> `javax.ws.rs.core.Response` _[getMaterialTexture]_
- **POST** `/materialeditor/{materialId}/persist` (path:materialId) -> `void` _[Persist]_
- **PUT** `/materialeditor/{materialId}/shader` (path:materialId) -> `void` _[setMaterialTexture]_

## public class net.rfactor2.app.multiplayer.MultiplayerRest  app=`multiplayer`

- **GET** `/multiplayer/join` (query:host, query:port, query:password) -> `void` _[join]_
- **POST** `/multiplayer/sendcommand/{command}` (path:command) -> `void` _[sendCommand]_
- **POST** `/multiplayer/servers/favorites` (query:host, query:port) -> `void` _[addServerToFavoritesServerList]_
- **DELETE** `/multiplayer/servers/favorites` (query:host, query:port) -> `void` _[removeServerFromFavoritesServerList]_
- **POST** `/multiplayer/servers/history` (query:host, query:port) -> `void` _[addServerToHistoryServerList]_
- **DELETE** `/multiplayer/servers/history` (query:host, query:port) -> `void` _[removeServerFromHistoryServerList]_
- **GET** `/multiplayer/join/state`  -> `net.rfactor2.game.MultiplayerJoinState` _[getJoinState]_
- **GET** `/multiplayer/join/downloadname`  -> `java.lang.String` _[getNameItemDownloading]_
- **GET** `/multiplayer/join/downloadnumber`  -> `int` _[getNumItemsDownloading]_
- **GET** `/multiplayer/join/downloadpercent`  -> `float` _[getDownloadPercent]_
- **GET** `/multiplayer/steam/status`  -> `boolean` _[getSteamStatus]_
- **POST** `/multiplayer/reconfigureserver`  -> `void` _[reconfigureServer]_

## public class net.rfactor2.app.options.OptionsRest  app=`options`

- **POST** `/options/testinputhook`  -> `void` _[testInputHook]_
- **GET** `/options/summary`  -> `net.rfactor2.options.Option>` _[getSummary]_
- **GET** `/options/calibrate`  -> `net.rfactor2.options.Option>` _[getCalibrationOptions]_
- **GET** `/options/difficulty`  -> `net.rfactor2.options.Option>` _[getDifficultyOptions]_
- **GET** `/options/display`  -> `net.rfactor2.options.Option>` _[getDisplayOptions]_
- **GET** `/options/graphics`  -> `net.rfactor2.options.Option>` _[getGraphicsOptions]_
- **GET** `/options/sound`  -> `net.rfactor2.options.Option>` _[getSoundOptions]_
- **GET** `/options/replay`  -> `net.rfactor2.options.Option>` _[getReplayOptions]_
- **POST** `/options/long`  -> `net.rfactor2.options.Option` _[setLongValue]_
- **POST** `/options/float`  -> `net.rfactor2.options.Option` _[setFloatValue]_
- **POST** `/options/string`  -> `net.rfactor2.options.Option` _[setStringValue]_
- **POST** `/options/long/raw`  -> `void` _[setLongValueRaw]_
- **POST** `/options/float/raw`  -> `void` _[setFloatValueRaw]_
- **POST** `/options/string/raw`  -> `void` _[setStringValueRaw]_
- **GET** `/options/joysticks`  -> `java.util.List<net.rfactor2.options.Joystick>` _[getJoysticks]_
- **GET** `/options/setting/{setting}` (path:setting) -> `net.rfactor2.options.Option` _[getSetting]_
- **GET** `/options/settings`  -> `net.rfactor2.options.Option>` _[getSettings]_
- **GET** `/options/plugins`  -> `net.rfactor2.options.Plugin>` _[getPlugins]_
- **GET** `/options/network`  -> `net.rfactor2.options.Option>` _[getNetworkOptions]_
- **POST** `/options/enableplugin/{key}` (path:key, query:enabled) -> `net.rfactor2.options.Plugin` _[setPluginEnabled]_
- **GET** `/options/graphics/status`  -> `net.rfactor2.options.GraphicsChanges` _[getGraphicsChangeStatus]_
- **POST** `/options/graphics/resetgraphics`  -> `void` _[resetGraphicsSettings]_
- **POST** `/options/graphics/revertgraphics`  -> `void` _[revertGraphics]_
- **POST** `/options/graphics/confirmgraphics`  -> `void` _[confirmgraphics]_
- **GET** `/options/calibrate/inputaxis`  -> `java.util.List<java.lang.Float>>` _[getInputAxis]_
- **POST** `/options/calibrate/inputaxis/{cc}` (path:cc) -> `void` _[setInput]_
- **GET** `/options/assign`  -> `java.lang.String>` _[getConfigurableControls]_
- **PUT** `/options/assign/{cc}` (path:cc) -> `java.lang.String>` _[setConfigurableControls]_
- **POST** `/options/assign/saveconfiguration`  -> `boolean` _[saveConfiguration]_
- **POST** `/options/assign/loadconfiguration`  -> `void` _[loadConfiguration]_
- **GET** `/options/assign/listconfigurations`  -> `java.util.List<java.lang.String>` _[listConfigurations]_
- **GET** `/options/assign/currentconfiguration`  -> `java.lang.String` _[currentConfiguration]_
- **POST** `/options/assign/detectController`  -> `java.lang.String` _[detectController]_
- **GET** `/options/assign/changestatus`  -> `java.util.List<java.lang.String>` _[getChangeInputStatusMessage]_
- **GET** `/options/FirstStart/HardwareReportedWheelRotation`  -> `int` _[getHardwareReportedWheelRotation]_

## public class net.rfactor2.app.race.RaceRest  app=`race`

- **GET** `/race/selection` (query:locale) -> `net.rfactor2.app.race.RaceSelection` _[getSelection]_
- **GET** `/race/getAllowedToStartRacing`  -> `boolean` _[getAllowedToStartRacing]_
- **POST** `/race/startRace`  -> `void` _[startRace]_
- **POST** `/race/quitGame` (query:restart) -> `void` _[quitGame]_
- **POST** `/race/changeTrackMultiplayer`  -> `javax.ws.rs.core.Response` _[changeTrackMultiplayer]_
- **POST** `/race/changeCarMultiplayer`  -> `javax.ws.rs.core.Response` _[changeCarMultiplayer]_
- **GET** `/race/series`  -> `java.util.List<net.rfactor2.race.Series>` _[listSeries]_
- **POST** `/race/series` (query:name, query:signature) -> `javax.ws.rs.core.Response` _[setActiveSeries]_
- **GET** `/race/series/{id}/image` (path:id) -> `javax.ws.rs.core.Response` _[getSeriesImage]_
- **GET** `/race/series/{id}/thumbnail` (path:id) -> `javax.ws.rs.core.Response` _[getSeriesThumbnail]_
- **GET** `/race/track` (query:locale) -> `java.util.List<net.rfactor2.race.Track>` _[listTracks]_
- **POST** `/race/track`  -> `void` _[setActiveTrack]_
- **GET** `/race/track/{id}/image` (path:id) -> `javax.ws.rs.core.Response` _[getTrackImage]_
- **GET** `/race/track/{id}/thumbnail` (path:id) -> `javax.ws.rs.core.Response` _[getTrackThumbnail]_
- **GET** `/race/track/{id}/trackmap` (path:id) -> `java.util.List<net.rfactor2.game.Waypoint>` _[getTrackMap]_
- **GET** `/race/car` (query:locale) -> `java.util.List<net.rfactor2.race.Car>` _[listCars]_
- **POST** `/race/car`  -> `javax.ws.rs.core.Response` _[setActiveCar]_
- **POST** `/race/carfile`  -> `javax.ws.rs.core.Response` _[setActiveCarVehFile]_
- **GET** `/race/car/{id}/image` (path:id, query:type) -> `javax.ws.rs.core.Response` _[getCarImage]_
- **GET** `/race/car/{id}/thumbnail` (path:id) -> `javax.ws.rs.core.Response` _[getCarThumbnail]_
- **POST** `/race/car/newcar`  -> `void` _[createNewTeamCar]_
- **GET** `/race/packages`  -> `java.util.List<net.rfactor2.game.Mod>` _[listPackages]_
- **GET** `/race/packagesV2`  -> `java.lang.String` _[listPackagesV2]_
- **GET** `/race/packages/status`  -> `net.rfactor2.game.ModUpdateInfo` _[getPackagesStatus]_
- **POST** `/race/packages/{id}/install` (path:id) -> `javax.ws.rs.core.Response` _[installPackage]_
- **POST** `/race/packages/{id}/uninstall` (path:id) -> `javax.ws.rs.core.Response` _[uninstallPackage]_
- **DELETE** `/race/packages/{id}` (path:id) -> `javax.ws.rs.core.Response` _[deletePackage]_
- **GET** `/race/car/tuning/disabled`  -> `boolean` _[getDisableTuningButton]_
- **POST** `/race/car/description`  -> `java.lang.String>` _[getVehicleDescription]_
- **POST** `/race/track/description`  -> `java.lang.String` _[getTrackDescription]_
- **POST** `/race/car/localization/{locale}` (path:locale) -> `java.lang.String` _[getVehicleLocalization]_
- **POST** `/race/overrideUrl`  -> `void` _[overrideUrl]_

## public class net.rfactor2.app.replay.ReplayRest  app=`replay`

- **POST** `/replay/playbackcommand`  -> `void` _[setPlaybackControl]_
- **PUT** `/replay/camera/focusforward`  -> `void` _[setCameraFocusForward]_
- **PUT** `/replay/camera/focusbackward`  -> `void` _[setCameraFocusBackward]_
- **PUT** `/replay/camera/{slotid}` (path:slotid) -> `void` _[setCameraFocusToSlot]_
- **POST** `/replay/replaycommand`  -> `void` _[setReplayControl]_
- **PUT** `/replay/replaytime`  -> `void` _[setReplayTime]_
- **GET** `/replay/numberofonboardcameras`  -> `int` _[getNumberOfOnboardCameras]_
- **POST** `/replay/resumedriving`  -> `void` _[resumeDriving]_

## public class net.rfactor2.app.sessions.SessionsRest  app=`sessions`

- **GET** `/sessions`  -> `net.rfactor2.sessions.Setting>` _[getSettings]_
- **GET** `/sessions/setting/{setting}` (path:setting) -> `net.rfactor2.sessions.Setting` _[getSetting]_
- **POST** `/sessions/practice/sessions`  -> `void` _[setPracticeSessions]_
- **POST** `/sessions/qualify/sessions`  -> `void` _[setQualificationSessions]_
- **POST** `/sessions/race/sessions`  -> `void` _[setRaceSessions]_
- **POST** `/sessions/warmup/sessions`  -> `void` _[setWarmupSessions]_
- **POST** `/sessions/settings`  -> `net.rfactor2.sessions.Setting` _[setLongValue]_
- **GET** `/sessions/amount`  -> `java.lang.Long>` _[getSessions]_
- **GET** `/sessions/weather/{session}` (path:session) -> `net.rfactor2.sessions.Weather>>` _[getWeatherSettings]_
- **GET** `/sessions/weather`  -> `net.rfactor2.sessions.Weather>>>` _[getWeather]_
- **POST** `/sessions/weather/{session}/{node}/{setting}` (path:session, path:node, path:setting) -> `net.rfactor2.sessions.Weather>` _[setWeatherValue]_
- **GET** `/sessions/opponents`  -> `java.util.List<net.rfactor2.sessions.Opponents>` _[getOpponents]_
- **GET** `/sessions/opponents/filter`  -> `java.util.List<net.rfactor2.sessions.OppFilter>` _[getOpponentsFilter]_
- **POST** `/sessions/opponents`  -> `net.rfactor2.app.sessions.SessionsRest$OpponentPayload` _[updateOpponentFilters]_
- **POST** `/sessions/opponents/all`  -> `net.rfactor2.app.sessions.SessionsRest$OpponentPayload` _[selectAllOpponents]_
- **DELETE** `/sessions/opponents/all`  -> `net.rfactor2.app.sessions.SessionsRest$OpponentPayload` _[deselectAllOpponents]_
- **POST** `/sessions/realroad`  -> `void` _[saveRealRoad]_
- **POST** `/sessions/ai/add`  -> `void` _[addAi]_
- **POST** `/sessions/ai/kick/{slotId}` (path:slotId) -> `void` _[kickAi]_
- **GET** `/sessions/Spectators`  -> `java.util.List<java.lang.String>` _[getSpectators]_

## public class net.rfactor2.app.start.StartRest  app=`start`

- **POST** `/start/openExternalBrowserToURL`  -> `net.rfactor2.app.start.RaceSelection` _[getSelection]_
- **GET** `/start/graphics/status`  -> `net.rfactor2.options.GraphicsChanges` _[getGraphicsChangeStatus]_
- **POST** `/start/graphics/confirmgraphicschanges`  -> `void` _[confirmedGraphicsChanges]_
- **GET** `/start/cshost`  -> `java.lang.String>` _[getCsHost]_

## public class net.rfactor2.app.tuning.TuningRest  app=`tuning`

- **GET** `/tuning` (query:vehFileName) -> `net.rfactor2.game.Tuning` _[get]_
- **PUT** `/tuning/upgrade/{upgradeType}/{name}` (path:upgradeType, path:name) -> `void` _[setUpgrade]_
- **PUT** `/tuning/upgradeClass/{name}` (path:name) -> `void` _[setUpgradeClass]_
- **POST** `/tuning/skins/createcustomskindir`  -> `java.lang.String` _[createCustomSkinDir]_
- **GET** `/tuning/skins`  -> `java.util.List<java.lang.String>` _[getSkins]_
- **PUT** `/tuning/skins/currentskin/{skin}` (path:skin) -> `void` _[setCurrentSkin]_
- **GET** `/tuning/skins/currentskin`  -> `java.lang.String` _[getCurrentSkin]_
- **GET** `/tuning/skins/currentdir`  -> `java.lang.String` _[getCurrentSkinDir]_
- **POST** `/tuning/trackconfig`  -> `void` _[createTrackConfigFile]_
- **DELETE** `/tuning/trackconfig`  -> `void` _[removeTrackConfigFile]_
- **GET** `/tuning/ai/params`  -> `net.rfactor2.game.AIParameters` _[getAIParams]_
- **POST** `/tuning/ai/params/{property}` (path:property) -> `javax.ws.rs.core.Response` _[getAIParams]_

## public class net.rfactor2.app.watch.WatchRest implements org.osgi.service.event.EventHandler  app=`watch`

- **SUB** `/watch/focus/{slotID}` (path:slotID) -> `void` _[focusOnSlot_Options]_
- **PUT** `/watch/focus/{slotID}` (path:slotID) -> `void` _[focusOnSlot]_
- **GET** `/watch/focus`  -> `int` _[focusedSlot]_
- **GET** `/watch/activeCamera`  -> `int` _[activeCamera]_
- **PUT** `/watch/focusForward`  -> `void` _[focusForward]_
- **PUT** `/watch/focusBackward`  -> `void` _[focusBackward]_
- **SUB** `/watch/focus/{cameraType}/{trackSideGroup}/{shouldAdvance}` (path:cameraType, path:trackSideGroup, path:shouldAdvance) -> `void` _[focus_Options]_
- **PUT** `/watch/focus/{cameraType}/{trackSideGroup}/{shouldAdvance}` (path:cameraType, path:trackSideGroup, path:shouldAdvance) -> `void` _[focus]_
- **PUT** `/watch/replayTime/{eventTime}` (path:eventTime) -> `void` _[replayTime]_
- **GET** `/watch/replayInfo`  -> `net.rfactor2.replay.Replay` _[getReplayInfo]_
- **PUT** `/watch/replayCommand/{replayCommand}` (path:replayCommand) -> `void` _[replayCommand]_
- **GET** `/watch/standings`  -> `java.util.List<net.rfactor2.app.watch.Vehicle>` _[standings]_
- **GET** `/watch/sessionInfo`  -> `net.rfactor2.app.watch.SessionInfo` _[sessionInfo]_
- **GET** `/watch/replays`  -> `java.util.List<net.rfactor2.replay.Replay>` _[getRefreshedList]_
- **GET** `/watch/play/{id}` (path:id) -> `net.rfactor2.replay.ReplayReturns` _[playReplay]_
- **DELETE** `/watch/replay/{id}` (path:id) -> `void` _[deleteReplay]_
- **PUT** `/watch/replay/rename/{id}` (path:id) -> `net.rfactor2.replay.ReplayActionStatus` _[renameReplay]_
- **GET** `/watch/standings/history`  -> `java.util.List<net.rfactor2.standings.StandingsEntry>>` _[getStandingsHistory]_
- **GET** `/watch/trackmap`  -> `java.util.List<net.rfactor2.game.Waypoint>` _[getTrackMap]_

## public class net.rfactor2.automation.GenerateTeams extends net.rfactor2.automation.RunnableBaseTask  app=`automation`


## public class net.rfactor2.automation.ImageMagick  app=`automation`

- **GET** `/automation/checkImageMagick`  -> `javax.ws.rs.core.Response` _[isImageMagickInstalled]_
- **GET** `/automation/checkImageMagickVersion`  -> `javax.ws.rs.core.Response` _[isImageMagickVersio]_
- **GET** `/automation/checkTexconv`  -> `javax.ws.rs.core.Response` _[isTexconvInstalled]_

## public abstract class net.rfactor2.automation.RunnableBaseTask implements java.lang.Runnable  app=``

- **GET** `/log`  -> `java.lang.String` _[progressLog]_
- **GET** `/start`  -> `javax.ws.rs.core.Response` _[startTask]_
- **GET** `/stop`  -> `javax.ws.rs.core.Response` _[stopTask]_
- **GET** `/status`  -> `java.lang.String` _[statusOfTask]_

## public class net.rfactor2.automation.TakeCarScreenshots extends net.rfactor2.automation.RunnableBaseTask  app=`automation`


## public class net.rfactor2.rest.ChatRest  app=`chat`

- **POST** `/chat`  -> `void` _[sendChat]_
- **GET** `/chat`  -> `java.util.List<net.rfactor2.game.ChatMessage>` _[messages]_

## public class net.rfactor2.rest.Navigation  app=`navigation`

- **POST** `/navigation/action/{action}` (path:action) -> `void` _[navigateAction]_
- **GET** `/navigation/state`  -> `net.rfactor2.rest.BundledState` _[getState]_
- **POST** `/navigation/setReferrer`  -> `void` _[setReferrer]_
- **GET** `/navigation/getReferrer`  -> `java.lang.String` _[getReferrer]_
- **POST** `/navigation/sendToLog`  -> `void` _[sendToLog]_

## public class net.rfactor2.rest.ProfileRest  app=`profile`

- **GET** `/profile`  -> `net.rfactor2.game.Profile` _[getProfile]_
- **POST** `/profile`  -> `void` _[setProfile]_
- **GET** `/profile/firstRun`  -> `boolean` _[getFirstRun]_
- **GET** `/profile/getAuthSessionTicket`  -> `java.lang.String>` _[getAuthSessionTicket]_
- **POST** `/profile/cancelAuthTicket`  -> `void` _[cancelAuthTicket]_

## public class net.rfactor2.rest.RSSRest  app=`rss`

- **POST** `/rss`  -> `byte[]` _[getRSSFeed]_

## public class net.rfactor2.rest.ScreenshotRest  app=`screenshot`

- **POST** `/screenshot`  -> `java.lang.String` _[takeScreenshot]_

## public class net.rfactor2.rest.TuningRest  app=`tuningMgr`

- **GET** `/tuningMgr` (query:vehFileName) -> `net.rfactor2.game.Tuning` _[getTuning]_
- **PUT** `/tuningMgr/upgrade/{upgradeType}/{name}` (path:upgradeType, path:name) -> `void` _[setUpgrade]_
- **PUT** `/tuningMgr/upgradeClass/{name}` (path:name) -> `void` _[setUpgradeClass]_
## DockerRF2 Manager

- `GET /api/instances/:id/getmod` returns the profile HTTP port, a bounded loopback TCP check,
  the selected server mod, component and base manifests, and package filenames. Each entry can
  include a matching package observed during a ModMgr installation. External availability
  remains unverified until tested with a client.
- `PATCH /api/instances/:id/getmod` accepts `{ "enabled": true }` for a stopped instance with
  an existing boolean `Multiplayer Server Options / Enable Autodownloads` field.
- `GET /api/instances/:id/plugins` returns the shared DLL inventory and selected profile state.
- `POST /api/instances/:id/plugins/upload?name=example.dll&replace=0` accepts one raw DLL up to 32 MiB.
  Use `replace=1` to replace a DLL previously installed by the manager.
- `PATCH /api/instances/:id/plugins/:file` accepts `enabled` or a `settings` object for the selected plugin.
  Use `{ "restore": true }` to restore only that plugin's previous profile settings.
- `DELETE /api/instances/:id/plugins/:file` removes a managed DLL and preserves profile settings.
- `POST /api/instances/:id/plugins/:file/restore` restores the previous DLL from backup.

Plugin writes require manager authentication, `RF2_PLUGIN_MANAGEMENT=1`, and the request header
`X-RF2-Plugin-Action: 1`. Stop the relevant instances before making changes.
