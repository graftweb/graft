// Playwright launches Chromium with --disable-features=...,ThirdPartyStoragePartitioning,..., so an app frame would
// share its storage across hosts, which no user's Chrome does. Chromium keeps the last --disable-features switch,
// so this one replaces Playwright's: its list without ThirdPartyStoragePartitioning.
export const chromiumDisabledFeatures =
  "--disable-features=" +
  [
    "AvoidUnnecessaryBeforeUnloadCheckSync",
    "DestroyProfileOnBrowserClose",
    "HttpsUpgrades",
    "HttpsFirstBalancedModeAutoEnable",
    "LensOverlay",
    "MediaRouter",
    "PaintHolding",
    "SuppressFullscreenFromUnfocusedView",
    "AvoidCorsURLLoaderRestartOnRedirect",
    "OptimizationHints",
    "NetworkTimeServiceQuerying",
    "AimEnabled",
    "PreconnectToSearch",
  ].join(",");
