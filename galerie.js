const el = id => document.getElementById(id);
const config = window.galleryConfig;
const api = config.api;
const project = config.projects.find(p => p.id === new URLSearchParams(location.search).get('zakazka')) || config.projects[0];
document.title = project.name + ' · ' + project.city + ' · Schválení fotografií';
document.querySelector('.location').textContent = project.city;
document.querySelector('h1').textContent = project.name;
document.querySelector('.intro').textContent = project.intro;
el('leftTag').textContent = project.beforeLabel;
document.querySelector('.history').hidden = Boolean(project.feedbackEmail);
for (const item of config.projects) {
  const url = new URL(location.pathname, location.origin);
  if (item !== config.projects[0]) url.searchParams.set('zakazka', item.id);
  url.hash = location.hash;
  const link = document.createElement('a');
  link.href = url.href;
  link.textContent = item.city + ' · ' + item.label;
  if (item === project) link.setAttribute('aria-current', 'page');
  el('project-links').append(link);
}
el('projects').hidden = config.projects.length < 2;

const encoder = new TextEncoder();
const secret = new URLSearchParams(location.hash.slice(1)).get('k') || '';
const cache = new Map();
const thumbnails = new Map();
const stateNames = { new: 'Přijato', done: 'Hotovo', question: 'K upřesnění', approved: 'Schváleno' };
const draftKey = 'foto-upravy:' + config.slug + (project === config.projects[0] ? '' : ':' + project.id) + ':' + location.pathname + ':draft';
let mediaKey, token, manifest, active, version, pendingId;
let draftPoints = [], highlighted = null, selecting = false, loading = false, sending = false;
let records = [], notesReady = false, notesError = false, notesRequest = 0, refreshing = false;
let drafts = {};
let sampleError = false;

const latest = entry => entry.versions.at(-1)?.revision ?? 0;
const versionName = number => number === 0 ? 'Originál' : 'Verze ' + number;
const slideKey = (id, number) => id + '@' + number;
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const approved = (id, number) => records.some(note => note.photo === id && note.revision === number && note.state === 'approved');

function message(text, error = false) {
  el('notice').classList.toggle('error', error);
  el('notice').textContent = text;
}

async function photo(file) {
  if (!cache.has(file)) {
    const request = (async () => {
      const base = file.endsWith('-dji.bin') ? manifest.fullMediaBase : 'media/';
      const response = await fetch(base + encodeURIComponent(file), { credentials: 'omit' });
      if (!response.ok) throw Error('Soubor se nepodařilo načíst.');
      const bytes = new Uint8Array(await response.arrayBuffer());
      const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: encoder.encode(file) }, mediaKey, bytes.subarray(12));
      return URL.createObjectURL(new Blob([clear], { type: 'image/jpeg' }));
    })();
    cache.set(file, request);
    request.catch(() => cache.delete(file));
  }
  return cache.get(file);
}

async function notesAPI(body) {
  const headers = { Authorization: 'Bearer ' + token };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(api, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error('Připomínky se nepodařilo spojit se studiem.');
  return response.json();
}

function split(value) {
  const position = Math.max(0, Math.min(100, Math.round(value)));
  el('figure').style.setProperty('--split', position + '%');
  el('split').value = position;
  el('split').setAttribute('aria-valuetext', position + ' procent původní fotografie');
  el('leftTag').hidden = version === 0 || position < 8;
  el('rightTag').hidden = version === 0 || position > 92;
}

function relative(event) {
  const rect = el('figure').getBoundingClientRect();
  const norm = (value, size) => Math.max(0, Math.min(1000, Math.round(1000 * value / size)));
  return { x: norm(event.clientX - rect.left, rect.width), y: norm(event.clientY - rect.top, rect.height) };
}

el('split').addEventListener('input', event => split(event.target.value));
el('split').addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.focus({ preventScroll: true });
  event.currentTarget.setPointerCapture(event.pointerId);
  split(relative(event).x / 10);
});
el('split').addEventListener('pointermove', event => {
  if (event.currentTarget.hasPointerCapture(event.pointerId)) split(relative(event).x / 10);
});

function saveDraft() {
  if (!active) return;
  const text = el('text').value;
  const key = slideKey(active.id, version);
  if (text || draftPoints.length) drafts[key] = { text, points: draftPoints, id: pendingId };
  else delete drafts[key];
  try { localStorage.setItem(draftKey, JSON.stringify(drafts)); } catch {}
}

function numberedPoints(revision = version) {
  return records.filter(note => note.photo === active.id && note.revision === revision && note.point)
    .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}

function drawPoints() {
  const saved = numberedPoints();
  const points = [...saved, ...draftPoints];
  el('markers').replaceChildren(...points.map((entry, index) => {
    const marker = document.createElement('span');
    marker.className = 'marker';
    marker.classList.toggle('saved', index < saved.length);
    marker.classList.toggle('selected', entry.id === highlighted);
    marker.style.left = entry.point.x / 10 + '%';
    marker.style.top = entry.point.y / 10 + '%';
    marker.textContent = index + 1;
    return marker;
  }));
}

function feedbackEmail() {
  return active?.versions.find(entry => entry.revision === version)?.feedbackEmail || project.feedbackEmail;
}

function prepareFeedbackEmail(lines) {
  const subject = project.city + ' · ' + project.label + ' · ' + active.finalName.slice(0, 2) + ' · ' + active.id + ' · verze ' + version;
  const body = ['Dobrý den,', '', ...lines].join('\n');
  const link = document.createElement('a');
  link.href = 'mailto:' + feedbackEmail() + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  link.click();
  message('Zprávu odešlete ze své e-mailové aplikace.');
}

function updatePointLabels() {
  const offset = numberedPoints().length;
  for (const [index, badge] of Array.from(el('point-drafts').querySelectorAll('.point-badge')).entries()) {
    badge.textContent = offset + index + 1;
  }
  el('submit-label').textContent = draftPoints.length + Number(Boolean(el('text').value.trim())) > 1
    ? 'Odeslat připomínky' : 'Odeslat připomínku';
  if (feedbackEmail()) el('submit-label').textContent = 'Připravit e-mail s připomínkou';
  drawPoints();
}

function renderPointDrafts(focusId) {
  const fields = draftPoints.map((entry, index) => {
    const item = document.createElement('section');
    item.className = 'point-draft';
    const header = document.createElement('header');
    const label = document.createElement('label');
    const badge = document.createElement('span');
    badge.className = 'point-badge';
    label.append('Bod ', badge);
    const field = document.createElement('textarea');
    field.id = 'point-text-' + index;
    field.rows = 2;
    field.maxLength = 1600;
    field.placeholder = 'Co na tomto místě upravit?';
    field.value = entry.text;
    label.htmlFor = field.id;
    field.addEventListener('focus', () => { highlighted = entry.id; drawPoints(); });
    field.addEventListener('input', () => {
      if (entry.attempted) {
        entry.id = crypto.randomUUID();
        entry.attempted = false;
        highlighted = entry.id;
        drawPoints();
      }
      entry.text = field.value;
      saveDraft();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = 'Odebrat bod';
    remove.onclick = () => {
      draftPoints = draftPoints.filter(draft => draft !== entry);
      highlighted = null;
      saveDraft();
      renderPointDrafts();
      el('point').focus();
    };
    header.append(label, remove);
    item.append(header, field);
    return item;
  });
  el('point-drafts').replaceChildren(...fields);
  updatePointLabels();
  syncControls();
  if (focusId) {
    const i = draftPoints.findIndex(entry => entry.id === focusId);
    el('point-text-' + i)?.focus();
  }
}

function selectionMode(enabled) {
  selecting = enabled;
  el('point').setAttribute('aria-pressed', String(enabled));
  el('point-label').textContent = enabled ? 'Klikněte do fotky · Zrušit' : 'Přidat bod do fotky';
  el('pick').hidden = !enabled;
  el('split').disabled = enabled;
}

function pick(point) {
  const id = crypto.randomUUID();
  draftPoints.push({ id, point, text: '' });
  highlighted = id;
  selectionMode(false);
  saveDraft();
  renderPointDrafts(id);
}

el('point').addEventListener('click', () => {
  selectionMode(!selecting);
  if (selecting) {
    el('figure').scrollIntoView({ block: 'nearest' });
    el('pick').focus({ preventScroll: true });
  }
});
el('pick').addEventListener('click', event => pick(event.detail ? relative(event) : { x: 500, y: 500 }));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && selecting) {
    selectionMode(false);
    el('point').focus();
  }
});
el('text').addEventListener('input', () => { pendingId = null; saveDraft(); updatePointLabels(); });

function row(note) {
  const item = document.createElement('article');
  item.className = 'note';
  const body = document.createElement('p');
  body.textContent = note.text;
  body.classList.toggle('approved', note.state === 'approved');
  const info = document.createElement('small');
  const stamp = new Date(note.created).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  info.textContent = (stateNames[note.state] || 'Přijato') + ' · ' + versionName(note.version ?? note.revision) + ' · ' + stamp;
  item.append(body, info);
  if (note.point) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-action';
    const number = numberedPoints(note.revision).findIndex(entry => entry.id === note.id) + 1;
    button.textContent = 'Ukázat bod ' + number;
    button.onclick = async () => {
      if (await showSlide(active, note.revision)) {
        highlighted = note.id;
        drawPoints();
        el('figure').scrollIntoView({ block: 'nearest' });
      }
    };
    item.append(button);
  }
  if (note.answer) {
    const answer = document.createElement('p');
    answer.className = 'answer';
    answer.textContent = 'Studio · ' + note.answer;
    item.append(answer);
  }
  return item;
}

function syncControls() {
  if (!active) return;
  const locked = loading || sending;
  const sampleAccepted = approved(manifest.sampleId, 1);
  el('sample').hidden = Boolean(manifest.completed);
  el('sample-approve').hidden = notesReady && sampleAccepted;
  el('sample-approve').disabled = locked || !notesReady;
  el('sample-revoke').hidden = !notesReady || !sampleAccepted;
  el('sample-revoke').disabled = locked;
  if (notesReady && sampleAccepted) el('sample-status').textContent = 'Souhlas se zpracováním zbývajících fotografií je uložen.';
  else if (!notesReady && notesError) el('sample-status').textContent = 'Souhlas teď nelze ověřit. Zkuste načíst připomínky znovu.';
  else if (!sampleError) el('sample-status').textContent = '';
  const accepted = approved(active.id, version);
  el('previous').disabled = locked || manifest.photos[0].id === active.id;
  el('next').disabled = locked || manifest.photos.at(-1).id === active.id;
  for (const id of ['submit', 'text', 'point', 'versions', 'unapprove']) el(id).disabled = locked;
  for (const field of el('point-drafts').querySelectorAll('textarea, button')) field.disabled = locked;
  const email = feedbackEmail();
  el('email-notice').hidden = !email;
  el('approve').disabled = locked || (!email && !notesReady) || accepted;
  el('approve').setAttribute('aria-pressed', String(accepted));
  el('approve-label').textContent = accepted ? 'OK · Schváleno' : 'OK · Schválit fotku';
  if (email) el('approve-label').textContent = 'Připravit souhlas e-mailem';
  el('unapprove').hidden = Boolean(email) || !accepted || !notesReady;
}

function showRecords() {
  if (!active) return;
  const notes = records.filter(note => note.photo === active.id);
  if (notes.length) {
    el('notes').replaceChildren(...notes.map(row));
  } else {
    const blank = document.createElement('p');
    blank.textContent = notesReady ? 'Zatím tu žádné nejsou.' : notesError ? 'Přehled se nepodařilo načíst.' : 'Načítám…';
    el('notes').replaceChildren(blank);
  }
  let total = 0;
  for (const entry of manifest.photos) {
    const { button, mark } = thumbnails.get(entry.id);
    const accepted = approved(entry.id, latest(entry));
    mark.hidden = !accepted;
    total += Number(accepted);
    button.setAttribute('aria-label', entry.title + ' · ' + entry.id + (accepted ? ' · schváleno' : ''));
  }
  el('progress').hidden = !notesReady || Boolean(project.feedbackEmail);
  el('progress').textContent = total + ' z ' + manifest.photos.length + ' schváleno';
  el('retry').hidden = !notesError;
  updatePointLabels();
  syncControls();
}

async function loadNotes() {
  if (project.feedbackEmail) { records = []; notesReady = true; notesError = false; showRecords(); return; }
  const request = ++notesRequest;
  try {
    const data = await notesAPI();
    if (request !== notesRequest) return;
    records = data.notes.map(note => ({ ...note, photo: note.photo || manifest.defaultPhoto }));
    notesReady = true;
    notesError = false;
  } catch {
    if (request !== notesRequest) return;
    notesReady = false;
    notesError = true;
  }
  showRecords();
}
el('retry').addEventListener('click', loadNotes);

async function setApproval(accept, fromText = false) {
  if (feedbackEmail() && !loading && !sending && accept) {
    prepareFeedbackEmail(['schvaluji fotografii ' + active.id + ' ve verzi ' + version + '.']);
    return;
  }
  if (loading || sending || !notesReady) {
    if (!notesReady) message('Schválení teď nelze ověřit. Zkuste načíst přehled znovu.', true);
    return;
  }
  sending = true;
  syncControls();
  const body = { action: accept ? 'approve' : 'unapprove', photo: active.id, revision: version };
  try {
    const result = await notesAPI(body);
    if (accept && (result.note?.state !== 'approved' || result.note.photo !== body.photo || result.note.revision !== body.revision)) throw Error();
    if (!accept && result.approved !== false) throw Error();
    records = records.filter(note => note.state !== 'approved' || note.photo !== body.photo || note.revision !== body.revision);
    if (accept) records.unshift(result.note);
    if (fromText) {
      el('text').value = '';
      pendingId = null;
      highlighted = null;
      selectionMode(false);
      saveDraft();
    }
    message(accept ? 'OK bylo uloženo k této fotce.' : 'Schválení bylo zrušeno.');
    await loadNotes();
  } catch { message('Změnu schválení se nepodařilo potvrdit. Zkuste to znovu.', true); }
  finally { sending = false; syncControls(); }
}
async function decideSample(accept) {
  if (sending || loading || !notesReady || !manifest.sampleId) return;
  sending = true;
  sampleError = false;
  syncControls();
  const id = manifest.sampleId;
  try {
    const result = await notesAPI({ action: accept ? 'approve' : 'unapprove', photo: id, revision: 1 });
    if (accept && (result.note?.photo !== id || result.note?.revision !== 1 || result.note?.state !== 'approved')) throw Error();
    if (!accept && result.approved !== false) throw Error();
    records = records.filter(record => record.photo !== id);
    if (accept) records.unshift(result.note);
    await loadNotes();
  } catch {
    sampleError = true;
    el('sample-status').textContent = 'Změnu se nepodařilo potvrdit. Zkuste to znovu.';
  } finally {
    sending = false;
    syncControls();
  }
}
el('sample-approve').onclick = () => decideSample(true);
el('sample-revoke').onclick = () => decideSample(false);
el('approve').onclick = () => setApproval(true);
el('unapprove').onclick = () => setApproval(false);

el('form').addEventListener('submit', async event => {
  event.preventDefault();
  const text = el('text').value.trim();
  if (loading || sending) return;
  selectionMode(false);
  if (!text && !draftPoints.length) {
    message('Napište připomínku nebo přidejte bod do fotky.', true);
    return;
  }
  const empty = draftPoints.find(entry => !entry.text.trim());
  if (empty) {
    const index = draftPoints.indexOf(empty);
    message('K bodu ' + (numberedPoints().length + index + 1) + ' doplňte připomínku nebo ho odeberte.', true);
    el('point-text-' + index).focus();
    return;
  }
  const confirm = /^ok[.!]?$/i.test(text);
  if (confirm && !draftPoints.length) { await setApproval(true, true); return; }
  if (confirm) {
    message('OK schvaluje celou fotku. Nejdřív odešlete připomínky k bodům.', true);
    el('text').focus();
    return;
  }
  if (feedbackEmail()) {
    const lines = draftPoints.map((entry, index) =>
      'Bod ' + (numberedPoints().length + index + 1) + ' (' + entry.point.x / 10 + ' % zleva, ' + entry.point.y / 10 + ' % shora) · ' + entry.text.trim());
    if (text) lines.unshift(text);
    prepareFeedbackEmail(lines);
    return;
  }
  if (text) pendingId ||= crypto.randomUUID();
  const entries = draftPoints.map(entry => ({ ...entry, text: entry.text.trim() }));
  if (text) entries.push({ id: pendingId, text, point: null });
  sending = true;
  syncControls();
  message('Odesílám…');
  let accepted = 0;
  for (const entry of entries) {
    const draft = draftPoints.find(draft => draft.id === entry.id);
    if (draft) draft.attempted = true;
    saveDraft();
    try {
      const body = { action: 'add', id: entry.id, photo: active.id, revision: version, text: entry.text, point: entry.point };
      const result = await notesAPI(body);
      if (result.note?.id !== body.id || result.note.photo !== body.photo) throw Error('Chybí potvrzení.');
      records = [result.note, ...records.filter(note => note.id !== entry.id)];
      if (draft) draftPoints = draftPoints.filter(item => item !== draft);
      else { el('text').value = ''; pendingId = null; }
      accepted++;
      saveDraft();
    } catch {}
  }
  highlighted = null;
  sending = false;
  renderPointDrafts();
  showRecords();
  if (accepted === entries.length) {
    message(accepted === 1 ? 'Připomínka byla přijata ke zpracování.' : 'Všechny připomínky byly přijaty ke zpracování.');
  } else {
    message('Potvrzeno ' + accepted + ' z ' + entries.length + '. Zbývající připomínky jsou tu k opakovanému odeslání.', true);
  }
  await loadNotes();
});

function buildThumbnails() {
  for (const [i, entry] of manifest.photos.entries()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'thumb';
    const img = new Image();
    img.alt = '';
    const title = document.createElement('span');
    title.textContent = (i + 1) + ' · ' + entry.title;
    const mark = document.createElement('span');
    mark.textContent = 'OK';
    mark.className = 'approved-mark';
    mark.hidden = true;
    button.append(img, title, mark);
    button.addEventListener('click', () => showSlide(entry));
    thumbnails.set(entry.id, { button, mark });
    el('thumbnails').append(button);
    photo(entry.thumbnail).then(url => { img.src = url; }).catch(() => {});
  }
}

function markActive() {
  const position = manifest.photos.findIndex(entry => entry.id === active.id);
  el('photo-title').textContent = active.title;
  el('photo-number').textContent = (position + 1) + ' / ' + manifest.photos.length + ' · ' + active.id;
  for (const [id, { button }] of thumbnails) {
    if (id === active.id) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  const strip = el('thumbnails'), button = thumbnails.get(active.id).button;
  const buttonBox = button.getBoundingClientRect(), stripBox = strip.getBoundingClientRect();
  if (buttonBox.left < stripBox.left || buttonBox.right > stripBox.right) {
    strip.scrollLeft += buttonBox.left - stripBox.left - (stripBox.width - buttonBox.width) / 2;
  }
}

function setVersions() {
  const options = [0, ...active.versions.map(v => v.revision)].map(n => new Option(versionName(n), String(n)));
  el('versions').replaceChildren(...options);
  el('versions').hidden = options.length === 1;
  el('version').hidden = options.length > 1;
  el('version').textContent = versionName(version);
  el('versions').value = String(version);
}

async function decode(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

async function showSlide(selection, number) {
  if (!selection || loading || sending) return false;
  const entry = manifest.photos.find(photo => photo.id === selection.id);
  number ??= latest(entry);
  if (active?.id === entry.id && version === number) return true;
  loading = true;
  syncControls();
  el('figure').setAttribute('aria-busy', 'true');
  try {
    const before = await photo(entry.before);
    const afterFile = entry.versions.find(v => v.revision === number)?.image;
    if (number !== 0 && !afterFile) throw Error();
    const after = afterFile ? await photo(afterFile) : before;
    const [base] = await Promise.all([decode(before), ...(afterFile ? [decode(after)] : [])]);
    active = entry;
    version = number;
    const draft = drafts[slideKey(active.id, version)];
    el('text').value = draft?.text || '';
    draftPoints = draft?.points || (draft?.point ? [{
      id: draft.id || crypto.randomUUID(), text: draft.text || '', point: draft.point
    }] : []);
    if (draft?.point && !draft?.points) el('text').value = '';
    pendingId = draft?.point && !draft?.points ? null : draft?.id || null;
    highlighted = null;
    el('before').src = before;
    el('before').alt = active.title + ' · ' + project.beforeAlt;
    el('before').hidden = !afterFile;
    el('after').src = after;
    el('after').alt = active.title + (afterFile ? ' · po úpravě' : ' · originál');
    el('figure').style.aspectRatio = base.naturalWidth + ' / ' + base.naturalHeight;
    el('split').hidden = el('divider').hidden = !afterFile;
    el('compare-help').textContent = afterFile ? 'Posuňte čáru pro porovnání.' : 'Zobrazen je originál.';
    el('download').href = after;
    el('download').dataset.file = afterFile ? (entry.versions.find(v => v.revision === number).download || afterFile) : (entry.beforeDownload || entry.before);
    el('download').download = number === 0 && entry.originalName ? entry.originalName : number === latest(entry) && entry.finalName ? entry.finalName : active.id + (afterFile ? '_upr_v' + number : '') + '.jpg';
    el('download').hidden = false;
    el('access').hidden = true;
    el('gallery-nav').hidden = el('workspace').hidden = false;
    selectionMode(false);
    el('rightTag').textContent = number === latest(entry) ? 'Po úpravě' : versionName(number);
    split(50);
    markActive();
    setVersions();
    renderPointDrafts();
    message('');
    showRecords();
    return true;
  } catch {
    if (active) {
      el('versions').value = String(version);
      message('Fotografii se nepodařilo načíst. Zkuste ji vybrat znovu.', true);
    }
    return false;
  } finally {
    loading = false;
    syncControls();
    el('figure').setAttribute('aria-busy', 'false');
  }
}

function move(delta) {
  const i = manifest.photos.findIndex(entry => entry.id === active.id);
  showSlide(manifest.photos[i + delta]);
}
el('previous').onclick = () => move(-1);
el('next').onclick = () => move(1);
el('versions').onchange = event => showSlide(active, Number(event.target.value));

async function loadManifest() {
  const response = await fetch(project.manifest + '?t=' + Date.now(), { cache: 'no-store' });
  if (!response.ok) throw Error();
  return response.json();
}

async function refresh() {
  if (refreshing || document.hidden || !active) return;
  refreshing = true;
  try {
    const nextManifest = await loadManifest();
    if (loading || sending) return;
    const entry = nextManifest.photos.find(photo => photo.id === active.id);
    if (entry && latest(entry) > latest(active)) {
      const autoOpen = version === latest(active) && !el('text').value.trim() && !draftPoints.length;
      manifest = nextManifest;
      active = entry;
      setVersions();
      if (autoOpen) await showSlide(entry, latest(entry));
    } else {
      manifest = nextManifest;
    }
    await loadNotes();
  } catch {} finally { refreshing = false; }
}

async function start() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    el('access').textContent = 'Fotografie se otevírají přes celý sdílený odkaz.';
    return;
  }
  try {
    const bytes = Uint8Array.from(atob(secret.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
    mediaKey = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
    token = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode('review:' + secret))));
    manifest = await loadManifest();
    try {
      const saved = JSON.parse(localStorage.getItem(draftKey));
      drafts = saved || {};
    } catch {}
    buildThumbnails();
    el('download').addEventListener('click', async event => {
      event.preventDefault();
      const file = el('download').dataset.file;
      const name = el('download').download;
      try {
        const link = document.createElement('a');
        link.href = await photo(file);
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        if (file.endsWith('-dji.bin')) {
          cache.delete(file);
          const objectUrl = link.href;
          setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
        }
      } catch { message('JPG se nepodařilo stáhnout. Zkuste to znovu.', true); }
    });
    const entry = manifest.completed ? manifest.photos[0] : manifest.photos.find(photo => photo.id === manifest.defaultPhoto);
    if (!await showSlide(entry)) throw Error();
    await loadNotes();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    setInterval(refresh, 60000);
  } catch {
    el('access').textContent = 'Galerii se nepodařilo otevřít. Zkontrolujte celý odkaz a zkuste stránku znovu načíst.';
  }
}
start();
