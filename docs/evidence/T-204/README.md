# T-204 phone-width captures (#454)

Login and chat at 375 CSS px in all three brand modes, for the plan §20.5 white-label "mobile" row
([#454](https://github.com/TerraOI/TerraOI/issues/454)). Captured on 2026-12-22 from `next dev` on the
branch that added `/dev/chat`, so they show fixture brands and fixture chat data, not a tenant's real
rows. The round "N" badge is the `next dev` indicator, not part of the app.

| File | Page | Mode |
|---|---|---|
| [sign-in-all-modes-375.png](sign-in-all-modes-375.png) | `/dev/sign-in` | terraoi, powered, customer (top to bottom) |
| [chat-terraoi-375.png](chat-terraoi-375.png) | `/dev/chat?mode=terraoi` | terraoi |
| [chat-powered-375.png](chat-powered-375.png) | `/dev/chat?mode=powered` | powered |
| [chat-customer-375.png](chat-customer-375.png) | `/dev/chat?mode=customer` | customer |

**How they were taken.** Headless Chrome driven over its DevTools protocol: one fresh tab per page,
`Emulation.setDeviceMetricsOverride` at width 375, height 812, scale 2, `mobile: true`, then a
full-height `Page.captureScreenshot`. On every page `innerWidth` and `scrollWidth` were both 375, so
nothing scrolls sideways. Chrome's own `--screenshot` flag cannot be used for this: headless Chrome
does not lay a page out narrower than about 500 px.

**Not covered here.** The staging captures of the real `/login` and `/chat` are still owed with the
rest of T-204's staging evidence (T-004 §20.8, [#396](https://github.com/TerraOI/TerraOI/issues/396)).
