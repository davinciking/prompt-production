/**
 * Local CLI simulator to test Ace's Gemini classification & replies before deploying.
 *
 * Usage:
 *   GEMINI_API_KEY=... npm run simulate
 *   GEMINI_API_KEY=... npm run simulate -- "What trousers are those?"
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../lib/config.js";
import { GeminiAceResponder } from "../lib/gemini.js";

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

const SAMPLE_CASES = [
  {
    label: "Supportive Holder",
    username: "rawdenim_jay",
    commentText: "That 12oz duck canvas drape is crazy clean. Book 1s with the straight break hits every time.",
  },
  {
    label: "Sizing / Smart Swap Question",
    username: "fitbuilder23",
    commentText: "Any budget alternative to those wide pleated trousers that still drapes clean over loafers?",
  },
  {
    label: "Playful Shades Tease",
    username: "hoops_and_fits",
    commentText: "Bro do you ever take the wrap-around shades off inside the warehouse lol",
  },
  {
    label: "Spam / Bot Self-Promo",
    username: "promo_boost_991",
    commentText: "DM me for collab!! Promote your page on @hype_promo_network 🔥🔥🔥",
  },
  {
    label: "Business / Sponsorship Inquiry",
    username: "sarah_brand_partnerships",
    commentText: "Hey Ace! We'd love to discuss a paid Q1 brand partnership and product seeding. Who handles your bookings?",
  },
];

async function main(): Promise<void> {
  loadLocalEnv();
  const config = loadConfig();
  const responder = new GeminiAceResponder(config);

  const customComment = process.argv.slice(2).join(" ").trim();
  const cases = customComment
    ? [{ label: "Custom Comment", username: "test_user", commentText: customComment }]
    : SAMPLE_CASES;

  const sampleCaption =
    "Proportion beats price tag every time. 24-inch cropped 12oz duck canvas jacket + 10-inch wide pleated trousers over the Nike Book 1. Clout is rented; quality is owned.";

  for (const c of cases) {
    const decision = await responder.decide({
      commentId: `sim_${Date.now()}`,
      username: c.username,
      commentText: c.commentText,
      mediaCaption: sampleCaption,
      mediaType: "REELS",
    });

    console.log(`\n=== ${c.label} (@${c.username}) ===`);
    console.log(`Comment : ${c.commentText}`);
    console.log(`Action  : ${decision.action}`);
    if (decision.reply_text) {
      console.log(`Ace     : ${decision.reply_text}`);
    }
    console.log(`Reason  : ${decision.reason}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
