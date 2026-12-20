import { createHash } from 'node:crypto';

export const categories = Object.freeze([
  { id: 'documents', name: 'Documents' },
  { id: 'images', name: 'Images' },
  { id: 'videos', name: 'Videos' },
  { id: 'audio', name: 'Audio' },
  { id: 'spreadsheets', name: 'Spreadsheets' },
  { id: 'presentations', name: 'Presentations' },
  { id: 'code-projects', name: 'Code & Projects' },
  { id: 'archives', name: 'Archives' },
  { id: 'installers', name: 'Installers' },
  { id: 'other', name: 'Other' },
]);

export const rulesVersion = 'phase2-rules-1';
const categoryById = new Map(categories.map((category) => [category.id, category]));
const extensionCategory = new Map();
function add(category, extensions) { for (const extension of extensions.split(' ')) extensionCategory.set(extension, category); }
add('documents', '.pdf .doc .docx .odt .rtf .txt .md');
add('images', '.png .jpg .jpeg .gif .bmp .webp .tif .tiff .svg .heic .raw');
add('videos', '.mp4 .m4v .mkv .mov .avi .wmv .webm .mpeg .mpg .m4v');
add('audio', '.mp3 .wav .flac .aac .m4a .ogg .opus .wma');
add('spreadsheets', '.csv .tsv .xls .xlsx .ods');
add('presentations', '.ppt .pptx .odp .key');
add('code-projects', '.c .h .cc .cpp .hpp .cs .fs .java .kt .go .rs .py .js .mjs .cjs .ts .tsx .jsx .html .css .scss .sh .ps1 .sql');
add('archives', '.7z .ar .br .bz2 .cab .gz .lz .lz4 .rar .tar .tgz .xz .z .zip .zst');
add('installers', '.apk .appx .appxbundle .deb .dmg .exe .img .iso .jar .msi .msix .msixbundle .msu .msp .pkg .rpm .vhd .vhdx .whl');

const videoExtensions = new Set(['.mp4', '.m4v', '.mkv', '.mov', '.avi', '.wmv', '.webm', '.mpeg', '.mpg']);
const subtitleExtensions = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);
const plainReviewExtensions = new Set(['.ini', '.cfg', '.conf', '.log', '.xml', '.toml', '.yaml', '.yml']);
const protectedExtensions = new Set([...extensionCategory].filter(([, id]) => ['archives', 'installers'].includes(id)).map(([extension]) => extension));

function stableId(value) { return createHash('sha256').update(value).digest('hex').slice(0, 24); }
function makeClassification(entry, { scopeMode = 'preserve' } = {}) {
  const extension = String(entry.extension ?? '').toLocaleLowerCase('en-US');
  const categoryId = extensionCategory.get(extension) ?? 'other';
  const nested = String(entry.relative_path ?? entry.path).includes('/');
  const projectProtected = Boolean(entry.project_root ?? entry.projectRoot);
  let confidence = extensionCategory.has(extension) ? 'high' : 'low';
  let disposition = 'move';
  let reviewReason = null;

  if (entry.protected || projectProtected || protectedExtensions.has(extension)) {
    disposition = 'protected';
    confidence = 'high';
    reviewReason = entry.protection_reason ?? entry.protectionReason ?? (projectProtected ? 'Detected project; kept together and protected.' : 'Archive or installer is protected by default.');
  } else if (scopeMode === 'preserve' && nested) {
    disposition = 'keep';
    reviewReason = 'Existing folder preserved by default.';
  } else if (!extensionCategory.has(extension)) {
    disposition = 'review';
    confidence = 'low';
    reviewReason = 'File type is not in the deterministic category rules.';
  } else if (plainReviewExtensions.has(extension)) {
    disposition = 'review';
    confidence = 'medium';
    reviewReason = 'Configuration or log file may belong with related files.';
  }

  return { relativePath: entry.relative_path ?? entry.path, categoryId, confidence, disposition, groupId: null, reviewReason };
}

export function classifyEntry(entry, options = {}) {
  return makeClassification(entry, options);
}

export function classifyMediaGroup(entries, { scopeMode = 'preserve' } = {}) {
  if (entries.length > 64) return entries.map((entry) => ({ ...makeClassification(entry, { scopeMode }), disposition: 'review', confidence: 'low', reviewReason: 'Related media group exceeds the safe grouping limit.' }));
  const videos = entries.filter((entry) => videoExtensions.has(entry.extension));
  const subtitles = entries.filter((entry) => subtitleExtensions.has(entry.extension));
  if (!videos.length && !subtitles.length) return entries.map((entry) => makeClassification(entry, { scopeMode }));
  if (videos.length !== 1 || entries.some((entry) => !videoExtensions.has(entry.extension) && !subtitleExtensions.has(entry.extension))) {
    return entries.map((entry) => ({ ...makeClassification(entry, { scopeMode }), disposition: 'review', confidence: 'low', reviewReason: videos.length > 1 ? 'Multiple videos share this filename stem.' : 'Media relationship is ambiguous.' }));
  }

  const id = stableId(`${entries[0].parent_key}\0${entries[0].stem_key}`);
  return entries.map((entry) => {
    const result = makeClassification(entry, { scopeMode });
    if (result.disposition === 'protected' || result.disposition === 'keep') return result;
    if (entry.protected || entry.project_root || (scopeMode === 'preserve' && String(entry.relative_path).includes('/'))) return result;
    return { ...result, categoryId: 'videos', confidence: 'high', disposition: 'move', groupId: id, reviewReason: null };
  });
}

export async function classifyPlan(store, planId, version, {
  batchSize = 64,
  yieldControl = () => new Promise((resolve) => setImmediate(resolve)),
  onProgress = () => {},
} = {}) {
  const plan = store.getPlan(planId, version);
  if (!plan || plan.status !== 'classifying' || plan.scan_complete !== 1) throw new Error('Only a complete scan can be classified.');
  const scopeMode = plan.scope_mode;
  const mediaExtensions = [...videoExtensions, ...subtitleExtensions];
  let afterPath = '';
  let classified = 0;
  for (;;) {
    const page = store.listEntries(planId, version, { afterPath, limit: batchSize, entryKind: 'file' });
    if (!page.length) break;
    const output = page.map((entry) => makeClassification(entry, { scopeMode }));
    store.updateClassificationBatch(planId, version, output);
    classified += output.length;
    afterPath = page.at(-1).relative_path;
    onProgress({ phase: 'deterministic-classification', processed: classified, total: plan.counts.files });
    await yieldControl();
  }

  let afterParent = '';
  let afterStem = '';
  for (;;) {
    const keys = store.listMediaStemKeys(planId, version, { afterParent, afterStem, extensions: mediaExtensions, limit: 64 });
    if (!keys.length) break;
    for (const key of keys) {
      const groupCount = store.countMediaStemEntries(planId, version, key.parent_key, key.stem_key, mediaExtensions);
      if (groupCount < 2) continue;
      let groupAfter = '';
      for (;;) {
        const groupEntries = store.listMediaStemEntries(planId, version, key.parent_key, key.stem_key, mediaExtensions, { afterPath: groupAfter, limit: batchSize });
        if (!groupEntries.length) break;
        const results = groupCount > 64
          ? groupEntries.map((entry) => ({ ...makeClassification(entry, { scopeMode }), confidence: 'low', disposition: 'review', reviewReason: 'Related media group exceeds the safe grouping limit.' }))
          : classifyMediaGroup(groupEntries, { scopeMode });
        store.updateClassificationBatch(planId, version, results);
        groupAfter = groupEntries.at(-1).relative_path;
        if (groupEntries.length < batchSize) break;
      }
    }
    afterParent = keys.at(-1).parent_key;
    afterStem = keys.at(-1).stem_key;
    await yieldControl();
  }
  return { classified };
}

export function categoryName(categoryId) {
  return categoryById.get(categoryId)?.name ?? null;
}
