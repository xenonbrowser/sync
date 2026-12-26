# Browsers

One build of the extension gives two packages: one for Chromium browsers and one
for Firefox. A browser counts as tested only when the installed package went
through the [end-to-end tests](../CONTRIBUTING.md#extension) in it. Another
Chromium browser from version 120 may work, but nobody has checked.

## Tested in

| Browser | Version | System | Package | Your own server | Xenon Account | Can do |
|---------|---------|--------|---------|-----------------|---------------|--------|
| Chrome | 159.0.8154.112 | Linux | chromium | passed | passed | all |
| Chromium | 156.0.8078.4 | macOS | chromium | passed | passed | all |
| Brave | 159.1.101.68 | Linux | chromium | passed | passed | all |
| Helium | 0.23.1.1 | macOS | chromium | passed | passed | all |
| Opera | 142.0.6098.63 | Linux | chromium | passed | passed | no tab groups |
| Vivaldi | 8.3.4191.64 | Linux | chromium | passed | not run | all |
| Firefox | 162.0.2 | macOS | firefox | passed | not run | all |
| Firefox | 162.0.2 | Linux | firefox | passed | passed | all |

Your own server was reached over HTTPS, or on the same computer. Firefox synced
with Chromium, and every other browser with a second profile of itself. That test covers connecting,
bookmarks, history, tabs, tab groups, sending a tab, restore points,
disconnecting and removing a device. In Firefox, the Xenon Account test covers
sign-in, pairing, bookmarks, tabs, the account portal's Vault, removing a device
and disconnecting. In the others it covers sign-up,
pairing, choosing what to sync, bookmarks, tabs, restore points, removing a
device, disconnecting, recovery and an update, against a local copy of the service. An
update keeps the device and its keys, also in Firefox with your own server. Both
tests check that the extension has no access to private windows.

## Not tested

- Restore points, recovery and an update with a Xenon Account in an installed Firefox.
  Simulated Firefox browsers cover them in the [client tests](testing.md).
- A copy installed or updated by a store, signed by it.
- The browser's own permission questions. The tests grant them in advance.
- Windows, and the oldest versions the packages accept (Chromium 120, Firefox 159).
- Vivaldi's own interface. The tests run Vivaldi without it, and then it saves no
  files, so the Xenon Account test can't get past the recovery kit.

The extension is not made for Microsoft Edge, for phones or for
[Safari](safari.md).

## Opera

Opera has more bookmark folders at the top than other browsers. Xenon Sync uses
two of them: the **Bookmarks bar**, and **Imported bookmarks** for what other
browsers keep in Other bookmarks. Speed Dials, Pinboard, Unsorted bookmarks,
Opera's own Other bookmarks and the Trash stay in Opera. Moving a synced bookmark
into one of those removes it from your other browsers, as deleting it does.

Tab groups do not sync in Opera, and the extension's settings say so there. Opera
ends a group that has one tab, and a synced group gets its tabs one at a time. The
tabs themselves sync.

## What each package can do

| | Chromium | Firefox |
|---|---|---|
| Xenon Account | yes | yes |
| Your own server | yes | yes |
| Bookmarks | yes | yes |
| History | yes | yes |
| Open tabs | yes | yes |
| Tab groups | yes | yes |
| Sending a tab | yes | yes |
| Site icons in the account portal | yes | no |
| Private windows | no | no |

History and rulesets need your own server ([limitations](limitations.md)). More
about Firefox is in [firefox.md](firefox.md).
