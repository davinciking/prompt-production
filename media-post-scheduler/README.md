# Social Media Content Scheduler

Hosted Zapier Durable TypeScript workflow (`workflow.ts`) that checks a Google Sheets **Social Media Content Calendar** every hour (Pacific Time) and publishes due scheduled posts to **Facebook Pages** (**Doctor Ace**) and **Instagram for Business** (**Ace**).

## Live Resources
- **Zapier Workflow:** https://zapier.com/workflow/01a28b9c-c0b2-7b16-b6ff-21c7a3db2b32
- **Workflow ID:** `01a28b9c-c0b2-7b16-b6ff-21c7a3db2b32`
- **Google Sheet:** https://docs.google.com/spreadsheets/d/16RL249meip4aI5k70PSfDJh4jDTd3LFd8dm2zoQk2Ao/edit
- **Schedule Trigger:** Every hour at `:00` (`America/Los_Angeles`, weekends included)

## Supported Post Formats
| Post Type | Facebook Pages (`Doctor Ace`) | Instagram for Business (`Ace`) |
| --- | --- | --- |
| `Photo` | `page_stream` (1 image URL) | `publish_media_v2` (1 image URL) |
| `Carousel` | `page_stream` (up to 10 image URLs) | `publish_media_v2` (2–10 image URLs) |
| `Video / Reel` | `page_video` (video URL + optional title) | `publish_video` (published as Reel) |
| `Text / Link` | `page_stream` (caption + optional link URL) | Skipped cleanly if `Platform = Both` (IG requires media) |

## Google Sheet Columns (`Content Calendar` tab)
| Col | Header | Notes |
| --- | --- | --- |
| A | `Publish Date/Time` | Pacific Time (`YYYY-MM-DD HH:MM`, `10:00 AM`, or `M/D/YYYY`) |
| B | `Platform` | `Both`, `Facebook`, or `Instagram` |
| C | `Post Type` | `Photo`, `Carousel`, `Video / Reel`, or `Text / Link` |
| D | `Caption / Message` | Main post text / caption |
| E | `Media URLs` | Public `https://` URL(s); paste standard Google Drive `Copy link` URLs directly (auto-converted to direct download URLs) or Dropbox/CDN links; comma- or newline-separated for Carousels |
| F | `Link URL (FB)` | Optional link URL for Facebook posts |
| G | `Video Title (FB)` | Optional title for Facebook video posts |
| H | `IG Location` | Optional location name for Instagram posts |
| I | `IG Tagged Users` | Optional comma-separated public `@handles` |
| J | `Save FB as Draft` | `Yes` saves Facebook posts to Meta Business Suite → Content → Drafts |
| K | `Status` | `Draft`, `Scheduled`, `Published`, or `Error` (only `Scheduled` rows run) |
| L | `Published At` | Auto-filled by Zapier in Pacific Time |
| M | `Post IDs / Notes` | Auto-filled with FB/IG IDs or error details |

## Security Note
No API keys, OAuth tokens, or Zapier connection credentials are stored in this repository—connections are managed inside Zapier and referenced only by alias (`google_sheets`, `facebook_pages`, `instagram_business`).
