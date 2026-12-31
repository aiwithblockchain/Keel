import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS, type DocContent } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const settings = source("../src/SettingsScreen.tsx");
const onboarding = source("../src/Onboarding.tsx");
const styles = source("../src/styles.css");
const i18nSource = source("../src/i18n.ts");

const LOCALES = ["en", "zh-Hans"] as const;

function allDocs(locale: (typeof LOCALES)[number]): DocContent[] {
  const t = STRINGS[locale];
  return [
    t.onboarding.docs.terms,
    t.onboarding.docs.privacy,
    t.onboarding.docs.community,
    t.settings.docs.licenses,
    t.settings.docs.productBoundary,
    t.settings.docs.communityReporting,
  ];
}

function flatText(doc: DocContent): string {
  return [
    doc.title,
    doc.meta ?? "",
    ...doc.blocks.flatMap((block) =>
      block.kind === "list" ? block.items : [block.text],
    ),
  ].join("\n");
}

test("all legal docs use structured blocks in both locales with no placeholders", () => {
  for (const locale of LOCALES) {
    for (const doc of allDocs(locale)) {
      assert.ok(doc.title.trim(), "every doc has a title");
      assert.ok(doc.blocks.length > 0, `${doc.title} has blocks`);
      assert.equal("body" in doc, false, "plain body field is gone");
      for (const block of doc.blocks) {
        if (block.kind === "list") {
          assert.ok(block.items.length > 0);
          for (const item of block.items) assert.ok(item.trim());
        } else {
          assert.ok(block.text.trim());
        }
      }
      assert.doesNotMatch(
        flatText(doc),
        /\bPrototype\b|未开始|占位/,
        `${doc.title} has no placeholder copy`,
      );
    }
  }
});

test("terms and privacy carry effective-date meta, headings and structured lists", () => {
  for (const locale of LOCALES) {
    const t = STRINGS[locale];
    const terms = t.onboarding.docs.terms;
    const privacy = t.onboarding.docs.privacy;
    assert.match(terms.meta ?? "", /^Effective date: December 25, 2026$|^生效日期：2026 年 12 月 25 日$/);
    assert.match(privacy.meta ?? "", /^Effective date: December 25, 2026$|^生效日期：2026 年 12 月 25 日$/);
    assert.ok(
      terms.blocks.some((block) => block.kind === "heading"),
      "terms have h3 headings",
    );
    assert.ok(
      terms.blocks.filter((block) => block.kind === "paragraph").length >= 10,
    );
    const list = privacy.blocks.find((block) => block.kind === "list");
    assert.ok(list, "privacy What we process is a list");
    assert.equal(list.kind === "list" ? list.items.length : 0, 11);
    assert.ok(
      privacy.blocks.some((block) => block.kind === "heading"),
      "privacy has h3 headings",
    );
  }
  assert.equal(
    STRINGS.en.onboarding.docs.terms.meta,
    "Effective date: December 25, 2026",
  );
  assert.equal(
    STRINGS.en.onboarding.docs.privacy.meta,
    "Effective date: December 25, 2026",
  );
  assert.equal(
    STRINGS["zh-Hans"].onboarding.docs.terms.meta,
    "生效日期：2026 年 12 月 25 日",
  );
  assert.equal(
    STRINGS["zh-Hans"].onboarding.docs.privacy.meta,
    "生效日期：2026 年 12 月 25 日",
  );
  assert.match(
    flatText(STRINGS.en.onboarding.docs.terms),
    /auto-renewing subscription/,
  );
  assert.match(
    flatText(STRINGS["zh-Hans"].onboarding.docs.terms),
    /自动续订订阅/,
  );
  assert.match(
    flatText(STRINGS.en.onboarding.docs.community),
    /CSAM/,
  );
  assert.equal(STRINGS.en.onboarding.docs.community.meta, undefined);
});

test("Licenses keeps the full MIT text and is marked as a release gate", () => {
  for (const locale of LOCALES) {
    const licenses = STRINGS[locale].settings.docs.licenses;
    assert.equal(licenses.meta, undefined);
    assert.equal(licenses.blocks.length, 1);
    const text = flatText(licenses);
    assert.match(text, /MIT License: Copyright \(c\) Microsoft Corporation/);
    assert.match(text, /Permission is hereby granted, free of charge/);
    assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
    assert.match(text, /Fluent Emoji/);
  }
  assert.match(
    i18nSource,
    /publishing the real third-party dependency\s+\*\s+list with its complete license texts remains a release gate/,
    "the dependency notice list stays a release gate",
  );
});

test("Settings renders structured docs in a focus-managed sheet", () => {
  assert.match(settings, /function docBody\(content: DocContent\)/);
  assert.match(settings, /<div className="doc-body">/);
  assert.match(settings, /content\.meta \? <p className="doc-meta">\{content\.meta\}<\/p> : null/);
  assert.match(settings, /if \(block\.kind === "heading"\)[\s\S]*?<h3 key=\{index\}>\{block\.text\}<\/h3>/);
  assert.match(settings, /if \(block\.kind === "list"\)[\s\S]*?<ul key=\{index\}>[\s\S]*?<li key=\{itemIndex\}>\{item\}<\/li>/);
  assert.match(settings, /\{docBody\(docContent\(doc\)\)\}/);
  assert.doesNotMatch(settings, /\.split\("\\n\\n"\)/);
  assert.match(settings, /className="sheet-wrap show"[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby="keel-doc-title"/);
  assert.match(settings, /<div className="sheet doc" ref=\{docDialogRef\}>/);
  assert.match(settings, /<h2 id="keel-doc-title">\{docContent\(doc\)\.title\}<\/h2>/);
  assert.match(settings, /useDialogFocus\(doc !== null, docDialogRef, closeDoc\)/);
  assert.match(onboarding, /<div className="doc-body">/);
  assert.match(onboarding, /<p className="doc-meta">\{copy\.docs\[doc\]\.meta\}<\/p>/);
  assert.match(onboarding, /copy\.docs\[doc\]\.blocks\.map/);
  assert.doesNotMatch(onboarding, /\.split\("\\n\\n"\)/);
});

test("doc reader typography and sticky header follow the design spec", () => {
  assert.match(
    styles,
    /\.sheet\.doc \.sheet-head\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*2;[^}]*margin:\s*0 -16px 10px;[^}]*background:\s*var\(--sheet-bg\);[^}]*border-bottom:\s*1px solid var\(--line\);/,
  );
  assert.match(styles, /\.sheet\.doc\s*\{\s*padding-top:\s*0;\s*\}/);
  assert.match(
    styles,
    /\.doc-body\s*\{[^}]*max-width:\s*68ch;[^}]*margin:\s*0 auto;[^}]*font-size:\s*17px;[^}]*line-height:\s*1\.7;[^}]*color:\s*var\(--doc-text\);/,
  );
  assert.match(
    styles,
    /\.doc-body p\s*\{\s*margin:\s*0 0 12px;\s*font-size:\s*17px;\s*line-height:\s*1\.7;\s*\}/,
  );
  assert.match(
    styles,
    /\.doc-body h3\s*\{[^}]*font-size:\s*20px;[^}]*font-weight:\s*600;[^}]*color:\s*var\(--text\);/,
  );
  assert.match(styles, /\.doc-body ul\s*\{[^}]*padding-left:\s*18px;/);
  assert.match(styles, /\.doc-body li\s*\{\s*margin-bottom:\s*4px;\s*\}/);
  assert.match(
    styles,
    /\.doc-body \.doc-meta\s*\{[^}]*margin:\s*0 0 16px;[^}]*font-size:\s*13px;[^}]*color:\s*var\(--text-muted\);/,
  );
  assert.match(
    styles,
    /html\.keel-platform-android \.sheet\.doc \.sheet-head \.ghost\s*\{\s*min-width:\s*48px;\s*min-height:\s*48px;\s*\}/,
  );
  assert.doesNotMatch(styles, /\.doc p\s*\{/);
});

test("en and zh-Hans legal docs have aligned block structure", () => {
  const enDocs = allDocs("en");
  const zhDocs = allDocs("zh-Hans");
  assert.equal(enDocs.length, zhDocs.length);
  for (let docIndex = 0; docIndex < enDocs.length; docIndex += 1) {
    const enDoc = enDocs[docIndex];
    const zhDoc = zhDocs[docIndex];
    assert.equal(
      enDoc.blocks.length,
      zhDoc.blocks.length,
      `${enDoc.title} block count matches zh-Hans`,
    );
    assert.deepEqual(
      enDoc.blocks.map((block) => block.kind),
      zhDoc.blocks.map((block) => block.kind),
      `${enDoc.title} block kinds align`,
    );
    for (let blockIndex = 0; blockIndex < enDoc.blocks.length; blockIndex += 1) {
      const enBlock = enDoc.blocks[blockIndex];
      const zhBlock = zhDoc.blocks[blockIndex];
      if (enBlock.kind === "list" && zhBlock.kind === "list") {
        assert.equal(
          enBlock.items.length,
          zhBlock.items.length,
          `${enDoc.title} list length aligns`,
        );
      }
    }
  }
});

test("legal text regression fence keeps the official clauses intact", () => {
  const enTerms = STRINGS.en.onboarding.docs.terms;
  const zhTerms = STRINGS["zh-Hans"].onboarding.docs.terms;
  const enHeadings = enTerms.blocks
    .filter((block) => block.kind === "heading")
    .map((block) => (block.kind === "heading" ? block.text : ""));
  for (const heading of [
    "The service",
    "Demo builds",
    "Accounts and acceptable use",
    "Free service and membership",
    "Your content",
    "Account deletion",
    "Availability and changes",
    "Refunds",
    "Disclaimers",
    "Limitation of liability",
    "Governing law",
    "Changes",
    "Contact",
  ]) {
    assert.ok(enHeadings.includes(heading), `terms keeps heading: ${heading}`);
  }
  const enTermsText = flatText(enTerms);
  for (const clause of [
    "These terms govern your use of Keel",
    "OmniWin Technologies LLC",
    "auto-renewing subscription",
    "lose the phrase, the remaining membership time cannot be transferred",
    "laws of Wyoming, USA",
    "omniwin@dessage.org",
    "Do not send or share child sexual abuse material",
  ]) {
    assert.ok(enTermsText.includes(clause), `terms keeps clause: ${clause}`);
  }
  const enPrivacy = STRINGS.en.onboarding.docs.privacy;
  const list = enPrivacy.blocks.find((block) => block.kind === "list");
  assert.ok(list && list.kind === "list" && list.items.length === 11);
  const prefixes = [
    "Identity and keys:",
    "Message delivery:",
    "Device:",
    "Media delivery:",
    "Relationships and blocks:",
    "Local data:",
    "Membership:",
    "Payments:",
    "Reports:",
    "Support:",
    "Technical data:",
  ];
  assert.deepEqual(
    list && list.kind === "list"
      ? list.items.map((item) => item.split(":")[0] + ":")
      : [],
    prefixes,
  );
  const enPrivacyText = flatText(enPrivacy);
  // Privacy no longer carries a CSAM report-evidence branch; the new report
  // clauses assert the address-level model. CSAM remains in terms (above)
  // and in the community guidelines.
  for (const clause of [
    "never sent to us",
    "Cloudflare R2",
    "We do not collect message content, message IDs, or plaintext with a report",
    "automated thresholds",
    "cleared after the mute expires",
    "aged 17 and older",
    "We do not sell personal information",
  ]) {
    assert.ok(enPrivacyText.includes(clause), `privacy keeps clause: ${clause}`);
  }
  const enLicenses = flatText(STRINGS.en.settings.docs.licenses);
  for (const clause of [
    "Microsoft Fluent Emoji (3D)",
    "Permission is hereby granted, free of charge",
    "THE SOFTWARE IS PROVIDED \"AS IS\"",
    "ACTION OF CONTRACT, TORT OR OTHERWISE",
  ]) {
    assert.ok(enLicenses.includes(clause), `licenses keeps clause: ${clause}`);
  }
  const zhTermsText = flatText(zhTerms);
  for (const clause of [
    "本条款适用于你使用 OmniWin Technologies LLC",
    "自动续订订阅",
    "美国怀俄明州法律",
    "omniwin@dessage.org",
    "儿童性虐待材料",
  ]) {
    assert.ok(zhTermsText.includes(clause), `zh terms keeps clause: ${clause}`);
  }
  assert.match(flatText(STRINGS.en.settings.docs.communityReporting), /Report/);
  assert.match(flatText(STRINGS.en.settings.docs.productBoundary), /Keel/);
});
