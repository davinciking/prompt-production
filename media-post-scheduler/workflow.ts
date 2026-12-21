import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";

const sdk = createZapierSdk();

const TIME_ZONE = "America/Los_Angeles";

const SHEETS_APP_KEY = "GoogleSheetsV2CLIAPI";
const SHEETS_CONNECTION = "google_sheets";
const SPREADSHEET_ID = "16RL249meip4aI5k70PSfDJh4jDTd3LFd8dm2zoQk2Ao";
const WORKSHEET_ID = "0";

const FB_APP_KEY = "FacebookV2CLIAPI";
const FB_CONNECTION = "facebook_pages";
const FACEBOOK_PAGE_ID = "1363819596820021";

const IG_APP_KEY = "InstagramBusinessCLIAPI";
const IG_CONNECTION = "instagram_business";
const INSTAGRAM_ACCOUNT_ID = "17841468148073270";

interface SheetRow {
  row?: number | string;
  id?: number | string;
  COL$A?: string; // Publish Date/Time
  COL$B?: string; // Platform
  COL$C?: string; // Post Type
  COL$D?: string; // Caption / Message
  COL$E?: string; // Media URLs
  COL$F?: string; // Link URL (FB)
  COL$G?: string; // Video Title (FB)
  COL$H?: string; // IG Location
  COL$I?: string; // IG Tagged Users
  COL$J?: string; // Save FB as Draft
  COL$K?: string; // Status
  COL$L?: string; // Published At
  COL$M?: string; // Post IDs / Notes
}

interface EvaluatedRow {
  rowNum: number;
  kind: "due" | "invalid-date" | "future";
  rawDate: string;
  rowData: SheetRow;
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      lookup[part.type] = part.value;
    }
  }
  const asUtc = Date.UTC(
    Number(lookup.year),
    Number(lookup.month) - 1,
    Number(lookup.day),
    Number(lookup.hour),
    Number(lookup.minute),
    Number(lookup.second),
  );
  return utcMs - asUtc;
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getTimeZoneOffsetMs(utcGuess, timeZone);
  const firstPass = utcGuess + offset1;
  const offset2 = getTimeZoneOffsetMs(firstPass, timeZone);
  return utcGuess + offset2;
}

function applyMeridiem(hour: number, meridiem?: string): number {
  if (!meridiem) return hour;
  const upper = meridiem.toUpperCase();
  if (upper === "AM") {
    return hour === 12 ? 0 : hour;
  }
  if (upper === "PM") {
    return hour === 12 ? 12 : hour + 12;
  }
  return hour;
}

function parsePacificDateTime(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Explicit ISO timezone offset or Z suffix
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }

  // YYYY-MM-DD [HH:MM[:SS] [AM|PM]]
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i,
  );
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const rawHour = isoMatch[4] ? Number(isoMatch[4]) : 0;
    const minute = isoMatch[5] ? Number(isoMatch[5]) : 0;
    const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
    const hour = applyMeridiem(rawHour, isoMatch[7]);
    return zonedWallClockToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      TIME_ZONE,
    );
  }

  // M/D/YYYY [H:MM[:SS] [AM|PM]]
  const usMatch = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i,
  );
  if (usMatch) {
    const month = Number(usMatch[1]);
    const day = Number(usMatch[2]);
    const year = Number(usMatch[3]);
    const rawHour = usMatch[4] ? Number(usMatch[4]) : 0;
    const minute = usMatch[5] ? Number(usMatch[5]) : 0;
    const second = usMatch[6] ? Number(usMatch[6]) : 0;
    const hour = applyMeridiem(rawHour, usMatch[7]);
    return zonedWallClockToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      TIME_ZONE,
    );
  }

  return null;
}

function formatPacificTimestamp(utcMs: number): string {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      lookup[part.type] = part.value;
    }
  }
  return `${lookup.year}-${lookup.month}-${lookup.day} ${lookup.hour}:${lookup.minute} PT`;
}

function parseListField(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;

  // Google Drive file link: https://drive.google.com/file/d/<FILE_ID>/view?...
  const driveFileMatch = trimmed.match(
    /^https?:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i,
  );
  if (driveFileMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveFileMatch[1]}`;
  }

  // Google Drive open/uc/thumbnail link with ?id=<FILE_ID>
  if (/^https?:\/\/drive\.google\.com\/(?:open|uc|thumbnail)\b/i.test(trimmed)) {
    const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/i);
    if (idMatch) {
      return `https://drive.google.com/uc?export=download&id=${idMatch[1]}`;
    }
  }

  // Google Drive usercontent direct link already works as-is
  if (/^https?:\/\/drive\.usercontent\.google\.com\//i.test(trimmed)) {
    return trimmed;
  }

  // Dropbox share link: swap dl=0 -> dl=1 (or append dl=1)
  if (/^https?:\/\/(?:www\.)?dropbox\.com\//i.test(trimmed)) {
    if (/[?&]dl=0\b/i.test(trimmed)) {
      return trimmed.replace(/([?&])dl=0\b/i, "$1dl=1");
    }
    if (!/[?&](?:dl|raw)=1\b/i.test(trimmed)) {
      const sep = trimmed.includes("?") ? "&" : "?";
      return `${trimmed}${sep}dl=1`;
    }
  }

  return trimmed;
}

function extractResultId(data: unknown[] | undefined): string {
  const first = data?.[0];
  if (first && typeof first === "object") {
    const rec = first as Record<string, unknown>;
    const candidate = rec.id ?? rec.post_id ?? rec.media_id;
    if (typeof candidate === "string" || typeof candidate === "number") {
      return String(candidate);
    }
  }
  return "ok";
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

const workflow = defineDurable({
  name: "social-media-content-scheduler",
  run: async (ctx) => {
    const runTime = await ctx.step("capture-run-time", async () => {
      const nowMs = Date.now();
      return {
        nowMs,
        publishedAtStr: formatPacificTimestamp(nowMs),
      };
    });

    const sheetPage = await ctx.step("fetch-calendar-rows", async () =>
      sdk.runAction({
        appKey: SHEETS_APP_KEY,
        actionType: "search",
        actionKey: "get_many_rows",
        connection: SHEETS_CONNECTION,
        inputs: {
          spreadsheet: SPREADSHEET_ID,
          worksheet: WORKSHEET_ID,
          range: "A:M",
          first_row: 2,
          row_count: 500,
          output_format: "all",
        },
      }),
    );

    const firstRecord = sheetPage.data[0] as
      | { formatted_rows?: SheetRow[] }
      | undefined;
    const allRows: SheetRow[] = firstRecord?.formatted_rows ?? [];

    const scheduledRows = allRows.filter(
      (r) => (r.COL$K ?? "").trim().toLowerCase() === "scheduled",
    );

    if (scheduledRows.length === 0) {
      return {
        checkedRows: allRows.length,
        scheduledRows: 0,
        processed: 0,
        skipped: true,
        reason: "no-scheduled-posts",
        checkedAt: runTime.publishedAtStr,
      };
    }

    const evaluatedRows = await ctx.step("evaluate-due-posts", async () => {
      const out: EvaluatedRow[] = [];
      for (let idx = 0; idx < scheduledRows.length; idx++) {
        const rowData = scheduledRows[idx];
        const rowNum = Number(rowData.row ?? rowData.id ?? idx + 2);
        const rawDate = (rowData.COL$A ?? "").trim();
        const scheduledMs = parsePacificDateTime(rawDate);
        if (scheduledMs === null) {
          out.push({ rowNum, kind: "invalid-date", rawDate, rowData });
        } else if (scheduledMs <= runTime.nowMs) {
          out.push({ rowNum, kind: "due", rawDate, rowData });
        } else {
          out.push({ rowNum, kind: "future", rawDate, rowData });
        }
      }
      return out;
    });

    const summary: Array<{
      row: number;
      status: string;
      notes: string;
    }> = [];

    for (const item of evaluatedRows) {
      const { rowNum, kind, rawDate, rowData } = item;

      if (kind === "future") {
        continue;
      }

      if (kind === "invalid-date") {
        const errNote = `Invalid Publish Date/Time "${rawDate}". Use YYYY-MM-DD HH:MM (Pacific Time).`;
        await ctx.step(`mark-invalid-date-row-${rowNum}`, async () =>
          sdk.runAction({
            appKey: SHEETS_APP_KEY,
            actionType: "write",
            actionKey: "update_row",
            connection: SHEETS_CONNECTION,
            inputs: {
              spreadsheet: SPREADSHEET_ID,
              worksheet: WORKSHEET_ID,
              row: String(rowNum),
              COL$K: "Error",
              COL$M: errNote,
            },
          }),
        );
        summary.push({ row: rowNum, status: "Error", notes: errNote });
        continue;
      }

      const platformRaw = (rowData.COL$B ?? "Both").trim().toLowerCase();
      const postTypeRaw = (rowData.COL$C ?? "Photo").trim().toLowerCase();
      const caption = (rowData.COL$D ?? "").trim();
      const mediaUrls = parseListField(rowData.COL$E ?? "").map(
        normalizeMediaUrl,
      );
      const linkUrl = (rowData.COL$F ?? "").trim();
      const videoTitle = (rowData.COL$G ?? "").trim();
      const igLocation = (rowData.COL$H ?? "").trim();
      const igTaggedUsers = parseListField(rowData.COL$I ?? "");
      const saveFbAsDraft =
        (rowData.COL$J ?? "").trim().toLowerCase() === "yes";

      const wantFacebook =
        platformRaw === "both" || platformRaw === "facebook";
      const wantInstagram =
        platformRaw === "both" || platformRaw === "instagram";

      const isVideo =
        postTypeRaw.includes("video") || postTypeRaw.includes("reel");
      const isTextOrLink =
        postTypeRaw.includes("text") || postTypeRaw.includes("link");

      const notes: string[] = [];
      let hasError = false;

      if (!wantFacebook && !wantInstagram) {
        hasError = true;
        notes.push(
          `Unknown Platform "${rowData.COL$B ?? ""}". Choose Both, Facebook, or Instagram.`,
        );
      }

      // --- Facebook Publishing ---
      if (wantFacebook) {
        try {
          if (isVideo) {
            if (mediaUrls.length === 0) {
              throw new Error("Video / Reel requires a Media URL.");
            }
            const fbVideoInputs: Record<string, unknown> = {
              page: FACEBOOK_PAGE_ID,
              source: mediaUrls[0],
            };
            if (caption) fbVideoInputs.description = caption;
            if (videoTitle) fbVideoInputs.title = videoTitle;

            const fbRes = await ctx.step(
              `publish-fb-video-row-${rowNum}`,
              async () =>
                sdk.runAction({
                  appKey: FB_APP_KEY,
                  actionType: "write",
                  actionKey: "page_video",
                  connection: FB_CONNECTION,
                  inputs: fbVideoInputs,
                }),
            );
            notes.push(`FB Video: ${extractResultId(fbRes.data)}`);
          } else {
            if (!isTextOrLink && mediaUrls.length === 0) {
              throw new Error(
                "Photo / Carousel post requires at least one Media URL.",
              );
            }
            if (!caption && !linkUrl && mediaUrls.length === 0) {
              throw new Error("Facebook post requires a Caption / Message.");
            }
            const fbPostInputs: Record<string, unknown> = {
              page: FACEBOOK_PAGE_ID,
              message: caption || " ",
              save_as_draft: saveFbAsDraft,
            };
            if (!isTextOrLink && mediaUrls.length > 0) {
              fbPostInputs.source = mediaUrls.slice(0, 10);
            }
            if (linkUrl) {
              fbPostInputs.link_url = linkUrl;
            }

            const fbRes = await ctx.step(
              `publish-fb-post-row-${rowNum}`,
              async () =>
                sdk.runAction({
                  appKey: FB_APP_KEY,
                  actionType: "write",
                  actionKey: "page_stream",
                  connection: FB_CONNECTION,
                  inputs: fbPostInputs,
                }),
            );
            const label = saveFbAsDraft ? "FB Draft" : "FB";
            notes.push(`${label}: ${extractResultId(fbRes.data)}`);
          }
        } catch (err) {
          hasError = true;
          notes.push(`FB Error: ${formatErrorMessage(err)}`);
        }
      }

      // --- Instagram Publishing ---
      if (wantInstagram) {
        if (isTextOrLink) {
          if (wantFacebook) {
            notes.push("IG skipped (Instagram requires photo or video)");
          } else {
            hasError = true;
            notes.push(
              "IG Error: Instagram does not support Text / Link-only posts; provide a photo or video.",
            );
          }
        } else {
          try {
            if (isVideo) {
              if (mediaUrls.length === 0) {
                throw new Error("Instagram Reel requires a video Media URL.");
              }
              const igVideoInputs: Record<string, unknown> = {
                instagramPageId: INSTAGRAM_ACCOUNT_ID,
                video: mediaUrls[0],
              };
              if (caption) igVideoInputs.caption = caption;
              if (igLocation) igVideoInputs.location = igLocation;
              if (igTaggedUsers.length > 0) {
                igVideoInputs.tagged_users = igTaggedUsers;
              }

              const igRes = await ctx.step(
                `publish-ig-reel-row-${rowNum}`,
                async () =>
                  sdk.runAction({
                    appKey: IG_APP_KEY,
                    actionType: "write",
                    actionKey: "publish_video",
                    connection: IG_CONNECTION,
                    inputs: igVideoInputs,
                  }),
              );
              notes.push(`IG Reel: ${extractResultId(igRes.data)}`);
            } else {
              if (mediaUrls.length === 0) {
                throw new Error(
                  "Instagram Photo / Carousel requires 1–10 image Media URLs.",
                );
              }
              const igPhotoInputs: Record<string, unknown> = {
                instagramPageId: INSTAGRAM_ACCOUNT_ID,
                media: mediaUrls.slice(0, 10),
              };
              if (caption) igPhotoInputs.caption = caption;
              if (igLocation) igPhotoInputs.location = igLocation;
              if (igTaggedUsers.length > 0) {
                igPhotoInputs.tagged_users = igTaggedUsers;
              }

              const igRes = await ctx.step(
                `publish-ig-photos-row-${rowNum}`,
                async () =>
                  sdk.runAction({
                    appKey: IG_APP_KEY,
                    actionType: "write",
                    actionKey: "publish_media_v2",
                    connection: IG_CONNECTION,
                    inputs: igPhotoInputs,
                  }),
              );
              notes.push(`IG: ${extractResultId(igRes.data)}`);
            }
          } catch (err) {
            hasError = true;
            notes.push(`IG Error: ${formatErrorMessage(err)}`);
          }
        }
      }

      const finalStatus = hasError ? "Error" : "Published";
      const combinedNotes = notes.join(" | ");

      await ctx.step(`update-calendar-row-${rowNum}`, async () =>
        sdk.runAction({
          appKey: SHEETS_APP_KEY,
          actionType: "write",
          actionKey: "update_row",
          connection: SHEETS_CONNECTION,
          inputs: {
            spreadsheet: SPREADSHEET_ID,
            worksheet: WORKSHEET_ID,
            row: String(rowNum),
            COL$K: finalStatus,
            COL$L: hasError ? "" : runTime.publishedAtStr,
            COL$M: combinedNotes,
          },
        }),
      );

      summary.push({
        row: rowNum,
        status: finalStatus,
        notes: combinedNotes,
      });
    }

    return {
      checkedRows: allRows.length,
      scheduledRows: scheduledRows.length,
      processed: summary.length,
      checkedAt: runTime.publishedAtStr,
      results: summary,
    };
  },
});

export default workflow;
