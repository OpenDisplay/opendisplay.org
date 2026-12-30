// The slideshow page (firmware/slideshow/index.html). It shows the pictures on a display, lets people
// add, order and remove some, asks when the display shall change them, and saves that over Bluetooth.
// Which pictures have to be sent and where they go is worked out in od-slideshow-plan.js.
(function () {
  'use strict';

  const Plan = OpenDisplaySlideshowPlan, Previews = OpenDisplaySlideshowPreviews, V3 = OpenDisplayV3;
  const { BACKEND, CAP, ERROR, FLAG, GUARD, SLIDESHOW_MODE, SLOT_STATE, STATE } = OpenDisplayStores;
  const $ = id => document.getElementById(id);

  // A display answers nothing while it draws, which can take a minute. The answers come afterwards.
  const ANSWER_MS = 130000, LATE_MS = 2000, BUSY_RETRY_MS = 2500;
  const LOOK_MS = 2000;              // how often the buttons and the battery are read
  const ASK_MS = 30000;              // how often the storage is asked, which also keeps the connection
  const IN_USE_MS = 5 * 60000;       // both only while somebody uses the page
  const LOST = 'The connection to the display was lost.';
  const NAMES = Plan.namesToList(OpenDisplayKeyStore.linkDisplay(location.search).name);

  const COLORS = ['black and white', 'black, white and red', 'black, white and yellow', 'four colors', 'six colors',
    'four shades of gray', '16 shades of gray', 'seven colors'];
  const LOOKS = {
    auto: { label: 'Auto', mode: 'auto', exposure: 1 },
    photo: { label: 'Photo', mode: 'burkes', exposure: 1, saturation: 1.1, shadows: 0.25, highlights: 0.2 },
    graphics: { label: 'Graphics', mode: 'ordered', exposure: 1, serpentine: false },
    poster: { label: 'Poster', mode: 'atkinson', exposure: 1.05, saturation: 1.35, shadows: 0.15, highlights: 0.35 }
  };

  let ble = null;            // the Bluetooth client; none in a browser without Bluetooth
  let link = 0;              // counts connections, so that work of an earlier one stops
  let linked = false;
  let linkText = '';         // what the Bluetooth client says while there is no connection
  let byItself = false;      // it connects again after the connection broke
  let lost = null, lose = null;   // a promise that fails when the connection ends, and its reject
  let turn = Promise.resolve();
  let late = false;          // the display takes its time to answer

  let device = null;         // the display that was read last; it stays when the connection is lost
  let problem = null;        // why this page cannot set up the connected display
  let slots = [];            // every slot of its storage
  let onDevice = null;       // its slideshow settings, null without a slideshow
  let shown = null;          // the picture on the screen: { slot } or, not saved, { name, thumb }; null: not known
  let battery = null;        // in percent
  let press = null;          // the last button press that was seen: { id, count, at }

  let list = [];             // the wanted pictures, in order
  let settings = null;       // the wanted slideshow settings
  let untouched = null;      // the settings as they were before somebody changed them here
  let wrong = '';            // what is wrong with them
  let otherTime = false;     // whether the time is typed in
  let chosen = null;         // the picture whose settings are open
  const known = new Map();   // checksum -> what this browser knows of a picture

  let busy = '';             // 'reading', 'saving' or 'showing'
  let adding = 0;            // how many times pictures are being added right now
  let watcher = 0;           // counts the loops that watch the display; only the last one goes on
  let job = null;            // while saving
  let failure = '';          // why the last saving ended early
  let justSaved = false;
  let usedAt = Date.now();

  // ---- small helpers --------------------------------------------------------------------------

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const put = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const make = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const copy = id => $(id).content.firstElementChild.cloneNode(true);

  /** Asks in a dialog. Resolves to true or false; with `field` to the text typed in, or null; with `option`, the label of a checkbox, to { checked } or null. */
  function dialog({ title, text, yes, field = false, option = '' }) {
    const box = $('ask'), input = $('askInput');
    $('askTitle').textContent = title;
    $('askText').replaceChildren(...text.map(part => { const p = make('p'); p.append(part); return p; }));
    $('askField').hidden = !field;
    $('askOption').hidden = !option;
    $('askOption').lastElementChild.textContent = option;
    $('askBox').checked = false;
    $('askYes').textContent = yes;
    input.value = box.returnValue = '';
    box.showModal();
    if (field) input.focus();
    return new Promise(resolve => box.addEventListener('close', () => {
      const agreed = box.returnValue === 'yes';
      resolve(field ? (agreed ? input.value : null) : option ? (agreed ? { checked: $('askBox').checked } : null) : agreed);
      input.value = '';
    }, { once: true }));
  }

  // ---- the wanted pictures --------------------------------------------------------------------

  // A picture in the list: { name, look, light, source, thumb, slot, digest, saved }. source: the cropped
  // picture, null without a copy in this browser; thumb: { blob, url, look }, the small preview; slot and
  // digest: where it is on the display and its checksum there, null for a new one; saved: the look it has there.
  const lookOf = ({ look, light }) => `${look} ${light}`;
  /** On the display, but with another look than wanted. */
  const isChanged = item => item.slot != null && !!item.source && item.saved !== lookOf(item);
  const place = item => ({ slot: isChanged(item) ? null : item.slot, fixed: !item.source });
  const stored = () => Plan.pictures(slots);

  /** The list entry of a picture on the display. */
  function entryOf({ slot, digest }) {
    const record = known.get(digest);
    const { name = '', look = 'auto', light = 100, source = null, thumb = null } = record || {};
    return { name, look, light, source, thumb, slot, digest, saved: record ? lookOf(record) : null };
  }

  const settingsChanged = () => !device.reading.works || !Plan.sameSettings(settings, onDevice);

  /** Whether saving changes the slideshow itself, and not only the pictures in a memory it doesn't play. */
  const slideshowChanged = () => list.length > 0 && !device.apart && (!!device.sources || settingsChanged());

  /** What is not on the display yet, in words. */
  function changes(settings = slideshowChanged()) {
    return Plan.changeList({
      added: list.filter(item => item.slot == null).length,
      changed: list.filter(isChanged).length,
      removed: stored().filter(p => !list.some(item => item.slot === p.slot)).length,
      moved: Plan.movedItems(list.map(item => item.slot)).size > 0,
      settings
    });
  }
  const pictureChanges = () => changes(false);
  const unsaved = () => !!device && changes().length > 0;
  /** Also counts settings that wait while only the pictures of another memory are managed. */
  const losesWork = () => unsaved() || (!!device?.apart && settingsChanged() && !Plan.sameSettings(settings, untouched));

  function edited() {
    failure = '';
    justSaved = false;
    note('');
    render();
  }

  /** Takes over a new order if the display can be brought to it. */
  function setList(wanted) {
    const plan = Plan.arrange(slots, wanted.map(place));
    // Taking a picture out is always possible: the display may have less room now than when they were added.
    if (plan.ok || wanted.length < list.length) {
      list = wanted;
      if (!list.includes(chosen)) chosen = null;
      edited();
      return true;
    }
    note(plan.reason === 'room' ? 'There is no room for another picture.'
      : 'That order doesn’t work. Pictures without a preview can’t be sent again, so they have to stay in their places.');
    return false;
  }

  function move(item, to) {
    if (to < 0 || to >= list.length || list[to] === item) return;
    const wanted = list.filter(other => other !== item);
    wanted.splice(to, 0, item);
    setList(wanted);
  }

  function note(text) {
    $('note').hidden = !text;
    put($('note'), text);
  }

  async function decode(file) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) {
      const image = new Image();
      image.src = URL.createObjectURL(file);
      try { await image.decode(); } finally { URL.revokeObjectURL(image.src); }
      if (!image.width || !image.height) throw e;
      return image;
    }
  }

  const blobOf = (canvas, type, quality) => new Promise((resolve, reject) =>
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('The picture could not be converted.'))), type, quality));

  /** The part of a picture that fits the screen. Drawings stay exact; photos become a JPEG, which is much smaller. */
  async function crop(file) {
    const picture = await decode(file);
    const { width, height } = device;
    const canvas = make('canvas', { width, height }), ctx = canvas.getContext('2d');
    const scale = Math.max(width / picture.width, height / picture.height);
    const w = picture.width * scale, h = picture.height * scale;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(picture, (width - w) / 2, (height - h) / 2, w, h);
    picture.close?.();
    const [exact, photo] = await Promise.all([blobOf(canvas, 'image/png'), blobOf(canvas, 'image/jpeg', 0.92)]);
    return exact.size <= photo.size * 1.5 ? exact : photo;
  }

  const nameOf = file => file.name.replace(/\.[^.]*$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 60) || 'Picture';

  /** Adds pictures to the list, or puts the first one in the place of `instead`. */
  async function add(files, instead = null) {
    const { id, kind } = device, unreadable = [];
    const isSame = () => device.id === id && device.kind === kind;   // it may be read again meanwhile
    let left = 0;
    adding++;
    renderSave();
    for (const file of instead ? files.slice(0, 1) : files) {
      if (!instead && Plan.placeForOne(slots, list.map(place)) < 0) { left++; continue; }
      let source;
      try { source = await crop(file); } catch (e) { unreadable.push(file.name); continue; }
      if (!isSame()) break;   // another display was connected meanwhile
      const item = { name: nameOf(file), look: 'auto', light: 100, source, thumb: null, slot: null, digest: null, saved: null };
      const at = instead ? list.indexOf(instead) : Plan.placeForOne(slots, list.map(place));
      if (at < 0) { left++; continue; }
      if (setList(instead ? list.map(other => (other === instead ? item : other)) : [...list.slice(0, at), item, ...list.slice(at)])) sketch(item);
      if (instead) { chosen = item; render(); }
    }
    adding--;
    const texts = [];
    if (left) texts.push(`There’s no room for ${left === files.length ? 'more pictures' : `${left} of these pictures`}.`);
    if (unreadable.length) texts.push(`This browser can’t open ${unreadable.join(', ')}. Use JPG, PNG or WebP.`);
    if (texts.length && isSame()) note(texts.join(' '));
    renderSave();
  }

  // ---- what they look like on the display -----------------------------------------------------

  /** A picture as the display will draw it. `scale` below 1 is quicker, for small previews. */
  async function draw(item, scale = 1) {
    const [lib, picture] = await Promise.all([OpenDisplayBLE.ditherReady(), decode(item.source)]);
    const { display, scheme, unitPalette } = device;
    const width = Math.round(device.width * scale), height = Math.round(device.height * scale);
    const canvas = make('canvas', { width, height }), ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(picture, 0, 0, width, height);
    picture.close?.();
    const look = LOOKS[item.look];
    const result = lib.dither(ctx.getImageData(0, 0, width, height), { ...look, exposure: look.exposure * item.light / 100,
      scheme, unitPalette, paletteId: 'auto', realistic: true, panelIcType: display.panelIcType,
      activeWidthMm: display.activeWidthMm, activeHeightMm: display.activeHeightMm });
    lib.paint(ctx, width, height, result.indices, result.preview);
    return { canvas, result };
  }

  /** Draws a picture smaller, so that its dots blend as they do on the display. */
  function shrink(from, to, width) {
    Object.assign(to, { width: Math.min(width, from.width), height: Math.round(Math.min(width, from.width) * from.height / from.width) });
    const ctx = to.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(from, 0, 0, to.width, to.height);
    return to;
  }

  /** A small preview, from a drawn picture. */
  async function thumbOf(canvas, look) {
    const blob = await blobOf(shrink(canvas, make('canvas'), 360), 'image/webp', 0.85);
    return { blob, url: URL.createObjectURL(blob), look };
  }

  let sketches = Promise.resolve();
  /** Makes the small preview of a picture, one after the other. */
  function sketch(item) {
    const look = lookOf(item);
    sketches = sketches.then(async () => {
      if (lookOf(item) !== look || !list.includes(item)) return;   // another look is wanted by now
      await pause(0);
      const { canvas } = await draw(item, device.width * device.height > 700000 ? 0.5 : 1);
      item.thumb = await thumbOf(canvas, look);
      renderPictures();
    }).catch(error => console.warn('Slideshow preview:', error));
  }

  // ---- the connection -------------------------------------------------------------------------

  function makeClient() {
    ble = new OpenDisplayBLE({
      deviceNamePrefix: 'OD',
      maxReconnectAttempts: 5,
      reconnectDelay: 2000,
      onConnect: () => {
        const mine = ++link;
        linked = true;
        busy = 'reading';
        lost = new Promise((_, reject) => { lose = reject; });
        lost.catch(() => {});
        render();
        setTimeout(() => { if (mine === link) readDisplay(); }, 450);
      },
      onDisconnect: () => {
        link++;
        watcher++;
        linked = late = false;
        if (busy === 'reading') busy = '';
        problem = null;
        lose?.(new Error(LOST));
        if ($('ask').open) $('ask').close('');
        render();
      },
      onStatusChange: message => {
        linkText = message;
        if (/^Reconnecting/.test(message)) byItself = true;
        render();
      },
      onError: () => {},
      onNotification: () => {},
      onLog: (message, type) => { if (type === 'error' || type === 'warning') console.warn('[BLE]', message); }
    });
    const wrongKey = OpenDisplayTexts.text('not_authorised');
    ble.requestKey = why => dialog({
      title: why?.startsWith(wrongKey) ? 'This display needs another key' : 'This display needs its key',
      text: why ? why.split(' The steps: ').map((part, i) => (i ? make('a', { href: part, target: '_blank', rel: 'noopener', textContent: 'How to factory-reset a display' }) : part))
        : ['It is claimed, so only somebody with its key can change it. The key is 32 characters long. The Toolbox shows it in the browser that claimed the display.'],
      yes: 'Continue',
      field: true
    });
    // After a wrong key it asks for another one, without the browser's own question in between.
    OpenDisplayBLE.secureOnConnect = client => OpenDisplaySec2Page.secure(client, { recover: () => true });
  }

  async function connect() {
    byItself = false;
    const say = message => { linkText = message; render(); };
    if (!await OpenDisplayBrowser.ensureWebBluetoothAvailable({ notify: message => say(message.replace(/\n+/g, ' ')) })) return;
    try { await ble.connect(NAMES); } catch (error) {
      if (!linked && !linkText) say(error.message);
    }
  }

  /** Work on the connection, one thing after the other. It gets a function that throws once the connection is gone. */
  function inTurn(work) {
    const mine = link, gone = lost;
    const check = () => { if (mine !== link || !linked) throw new Error(LOST); };
    const run = turn.then(() => { check(); return Promise.race([gone, work(check)]); });
    turn = run.catch(() => {});
    return run;
  }

  const isBusy = error => (error.kind === 'refused' && error.code === ERROR.BUSY)
    || !!(error.nackFrame && OpenDisplaySec2Policy.explainConfigNack(error.nackFrame)?.busy);

  /**
   * One request to the display, again as long as it is busy. The page says so when the answer takes
   * long, unless that is to be expected (`long`: an upload).
   */
  async function request(send, long = false) {
    const mine = link, until = Date.now() + ANSWER_MS;
    const wait = (now) => { if (mine === link && late !== now) { late = now; render(); } };
    for (;;) {
      const timer = long ? 0 : setTimeout(wait, LATE_MS, true);
      try {
        const answer = await send();
        clearTimeout(timer);
        wait(false);
        return answer;
      } catch (error) {
        clearTimeout(timer);
        if (!isBusy(error) || Date.now() > until) { wait(false); throw error; }
      }
      wait(true);
      await pause(BUSY_RETRY_MS);
      if (mine !== link) throw new Error(LOST);
      if (long) wait(false);
    }
  }

  const readConfig = () => new Promise((resolve, reject) => {
    ble.readConfig((bytes, error) => (bytes ? resolve(Uint8Array.from(bytes)) : reject(error))).catch(reject);
  });
  const readVersion = () => new Promise(resolve => {
    ble.readFirmwareVersion(info => resolve(info)).catch(() => resolve(null));
  });

  const TOOLBOX = 'toolbox', AGAIN = 'again';
  let apartFrom = null;      // the memory somebody manages although its slideshow has no card: { display, store }

  /** Everything this page has to know about the connected display, or { problem }. */
  async function readAll(check) {
    const stop = (title, text, action) => ({ problem: { title, text, action } });
    const version = await readVersion(), ident = ble.ident;
    const versionText = version ? `${version.major}.${version.minor}.${version.patch ?? 0}` : null;
    if (ident && !Object.values(Plan.TARGET).includes(ident.target)) return stop('This display has no slideshow', 'This kind of display can’t keep several pictures.');
    if (!ident || ident.protoMinor < 10) {
      return stop('This display needs newer firmware', `The slideshow works from firmware 3.5.0 on.${versionText ? ` This one has ${versionText}.` : ''} You can update it in the Toolbox.`, TOOLBOX);
    }
    if (ident.claimMode && !ident.claimed) return stop('This display is being set up', OpenDisplaySec2Page.CLAIM_MODE_NOTICE, AGAIN);
    if (ble.sec2Result === 'failed') return stop('This page has no key for this display', OpenDisplayTexts.text('not_authorised'), AGAIN);
    check();

    let config;
    try { config = await request(readConfig); } catch (error) {
      if (OpenDisplayBLE.isAuthError(error)) return stop('This page has no key for this display', OpenDisplayTexts.text('not_authorised'), AGAIN);
      return error.noConfig ? stop('This display isn’t set up yet', 'Set it up in the Toolbox first, then come back.', TOOLBOX)
        : stop('The display’s settings could not be read', error.message, AGAIN);
    }
    check();
    const parsed = ble.parseConfigBytes(config);
    const display = ble.extractDisplayConfig(parsed);
    const complete = [0x01, 0x02, 0x04, 0x20].every(id => parsed.packets.some(p => p.id === id));
    if (!display || !complete) return stop('This display isn’t set up completely', 'Open it in the Toolbox and finish its settings first.', TOOLBOX);
    const scheme = display.colorScheme;
    if (!COLORS[scheme]) return stop('This page can’t send pictures to this display', `Its settings name color scheme ${scheme}, which this page doesn’t know.`, TOOLBOX);
    const kind = V3.firmwareKind({ ident, firmwareFlags: V3.firmwareFlagsOf(parsed.packets) });
    if (!V3.standardPermissions(kind).configWrite) return stop('This display can’t be changed here', 'Its maker doesn’t let other tools change its settings.');

    const { pixelWidth, pixelHeight } = display, turned = display.rotation % 2 === 1;
    const frameLayout = V3.honoursFrameLayout(ident, version) ? display.frameLayout || OpenDisplayFrameLayout.IDENTITY : null;
    let frameBytes, reading;
    try {
      frameBytes = OpenDisplayFrameLayout.frameSize(frameLayout, scheme, pixelWidth, pixelHeight);
      reading = Plan.readSettings(config, ident.target);
    } catch (error) { return stop('This page can’t use this display’s settings', error.message, TOOLBOX); }
    const drive = ble.extractDriveModes(parsed);
    const mode = drive.modes.find(m => m.modeIndex === 0) || null;
    const palette = mode && mode.passes === 1 ? OpenDisplayCalibration.unitPalette(mode, scheme) : null;
    const found = {
      id: ble.device?.id, name: ble.device?.name || 'Your display', target: ident.target, claimed: !!ident.claimed, display, scheme, frameLayout, frameBytes,
      width: turned ? pixelHeight : pixelWidth, height: turned ? pixelWidth : pixelHeight,
      driveModeIndex: mode ? 0 : null, unitPalette: palette?.ok ? palette : null,
      codeMap4: scheme === 5 ? V3.wireMapFromCodeMap(drive.gray4Map) || null
        : V3.deviceIsConfigDriven(versionText, drive) ? V3.wireMapFromCodeMap(drive.codeMap) || [0, 1, 2, 3] : null,
      power: parsed.packets.find(p => p.id === 0x04)?.powerOption || null,
      msd: OpenDisplayMsd.extractMsdOptsFromParsedConfig(parsed), reading,
      // the storage chosen here, as long as it isn’t saved
      wanted: (device?.id === ble.device?.id ? device?.wanted : null) ?? (apartFrom?.display === ble.device?.id ? apartFrom?.store : null) ?? null,
      play: device?.id === ble.device?.id ? device?.play !== false : true
    };
    found.kind = `${found.width}x${found.height}/${scheme}`;
    const storage = await readStorage(found, check);
    return storage.problem ? storage : { found: Object.assign(found, storage) };
  }

  /** Which storage of a display is filled, and every slot in it. */
  async function readStorage({ target, frameBytes, wanted, play }, check) {
    const stop = (title, text, action) => ({ problem: { title, text, action } });
    const simple = target === Plan.TARGET.SILABS || target === Plan.TARGET.OM6626;   // only has the older slot commands
    ble.stores = simple ? new OpenDisplaySlots.SlotClient(ble, { frameBytes }) : new OpenDisplayStores.StoreClient(ble);
    ble.stores.timeoutMs = ANSWER_MS;
    await ble.readIdent(ANSWER_MS);   // waits until it is done drawing; discover() would not
    const about = await ble.stores.discover();
    check();
    if (!about) return stop('The picture storage doesn’t answer', 'Switch the display off and on, then connect again.', AGAIN);
    if (!ble.stores.canChange) return stop('Claim this display first', 'It takes pictures for a slideshow only from its owner. Claim it in the Toolbox, then come back.', TOOLBOX);
    const infos = [];
    for (const id of about.ids) infos.push(await request(() => ble.stores.info(id)));
    const tells = !!(about.capabilities & CAP.SLIDESHOW);
    const status = tells ? await request(() => ble.stores.slideshowInfo()) : null;
    const roomIn = info => Plan.capacity(info, frameBytes, target);
    const { info, sources, alsoPlaying, choices, elsewhere, apart } = Plan.pickStore(infos, status, roomIn, wanted, play);
    if (!info) return stop('This display has no room for pictures', 'It has no memory that a slideshow could use.');
    if (simple && info.state === STATE.ABSENT) {
      return stop('The display finds no picture memory', 'Its settings name no memory chip, or the chip doesn’t answer. Check the external flash in the Toolbox.', TOOLBOX);
    }
    const state = Plan.storeStatus(info);
    if (state === 'no-card') {
      return stop('The display finds no SD card', 'Its pictures go to an SD card. Insert one that is formatted as FAT32 and try again: '
        + 'new cards from 64 GB up usually come as exFAT.'
        // Bluetooth updates keep the old flash layout, which has no place for the choice of a memory.
        + (!tells && target === Plan.TARGET.ESP32 ? ' To use the built-in memory without a card, install the firmware again over USB in the Toolbox. '
          + 'This works on displays with 16 or 32 MB of flash and erases the pictures in the built-in memory.' : ''), choices.length ? { manage: choices[0] } : AGAIN);
    }
    if (state === 'unusable') return stop('The picture storage can’t be used', 'Switch the display off and on, then connect again.', AGAIN);
    const room = roomIn(info);
    if (!room) return stop('This display has no room for pictures', 'Its memory is too small to keep one for a slideshow.');
    // A storage that has to be set up first has only slots to be.
    const all = info.flags & FLAG.SLOT_LIST ? await request(() => ble.stores.listSlots(info))
      : Array.from({ length: room }, (_, slot) => ({ slot, state: SLOT_STATE.FREE, digest: 0 }));
    let others = 0;
    for (const other of alsoPlaying) {
      if (other.flags & FLAG.SLOT_LIST) others += Plan.pictures(await request(() => ble.stores.listSlots(other))).length;
    }
    check();
    return { store: info, sources, choices, elsewhere, apart, alsoPlaying: others ? { count: others, where: Plan.storeName(alsoPlaying[0]) } : null, tells, status, slots: all };
  }

  /** What the display says it shows. */
  function takeGlass(status) {
    const glass = status?.glass;
    if (glass && glass.id === device.store.id && stored().some(p => p.slot === glass.slot && p.digest === glass.digest)) shown = { slot: glass.slot };
    else if (shown?.slot != null) shown = null;   // a picture that is not saved stays until another one comes
  }

  async function readDisplay() {
    busy = 'reading';
    problem = null;
    render();
    try {
      const answer = await inTurn(readAll);
      if (answer.problem) { problem = answer.problem; return; }
      const { found } = answer;
      const before = device, same = before && before.id === found.id && before.kind === found.kind;
      if (before && !same && losesWork() && !await dialog({
        title: `Continue with ${found.name}?`,
        text: [`The changes you haven’t saved are for ${before.name}. They are lost when you continue.`],
        yes: 'Continue'
      })) { ble.disconnect(); return; }
      if (!same) known.clear();
      await loadPreviews(found);
      if (!linked) return;
      const kept = same ? { before: stored(), clean: Plan.sameSettings(settings, onDevice) } : null;
      device = found;
      battery = null;
      press = null;
      onDevice = found.reading.now;
      if (!kept || kept.clean) startSettings();
      if (kept && before.store.id !== found.store.id) {
        // It plays from another memory now, for example because its card was taken out.
        list = list.filter(item => item.slot == null);
        takeOver(found.slots, []);
        note(`The display now uses ${Plan.storeName(found.store)}. These are the pictures in it.`);
      } else if (kept) takeOver(found.slots, kept.before);
      else {
        slots = found.slots;
        list = stored().map(entryOf);
        chosen = null;
        failure = '';
        justSaved = false;
        note('');
      }
      shown = null;
      takeGlass(found.status);
      watch();
    } catch (error) {
      if (linked) problem = { title: 'The display could not be read', text: error.message, action: AGAIN };
    } finally {
      if (busy === 'reading') busy = '';
      render();
    }
  }

  async function loadPreviews({ kind, slots }) {
    const missing = Plan.pictures(slots).map(p => p.digest).filter(digest => !known.has(digest));
    for (const [digest, record] of await Previews.load(kind, missing)) {
      known.set(digest, { ...record, thumb: record.thumb && { blob: record.thumb, url: URL.createObjectURL(record.thumb), look: lookOf(record) } });
    }
  }

  /** Goes on with the pictures of another storage of the display. It plays from there once that is saved. */
  async function pickStorage(id) {
    if (busy || !linked || id === device.store.id) return;
    if (adding) { note('Your pictures are still being opened. Try again in a moment.'); return; }
    const mine = link, { wanted } = device;
    if (pictureChanges().length && (!await dialog({
      title: 'Change the memory?',
      text: ['The changes to the pictures that you haven’t saved are lost.'],
      yes: 'Change it'
    }) || busy || mine !== link)) return;
    busy = 'reading';
    $('pictures').inert = true;   // the list is about to be replaced
    render();
    try {
      const storage = await inTurn(check => readStorage({ ...device, wanted: id, play: true }, check));
      if (storage.problem) throw new Error(`${storage.problem.title}. ${storage.problem.text}`);
      await loadPreviews({ kind: device.kind, slots: storage.slots });
      if (mine !== link) return;
      Object.assign(device, storage, { wanted: id, play: true });
      slots = storage.slots;
      list = stored().map(entryOf);
      chosen = null;
      shown = null;
      takeGlass(storage.status);
      edited();
    } catch (error) {
      device.wanted = wanted;
      if (mine === link) note(`The other memory could not be read. ${error.message}`);
    } finally {
      $('pictures').inert = false;
      if (busy === 'reading') busy = '';
      render();
    }
  }

  /** Whether the slideshow moves to the memory that was chosen, or only its pictures are managed. */
  function pickPlay(play) {
    Object.assign(device, { play, wanted: device.store.id, apart: !play, sources: play ? [device.store.id] : null });
    edited();
  }

  function startSettings() {
    settings = Plan.firstSettings(device.reading);
    checkSettings();
    untouched = { ...settings };
    otherTime = settings.minutes != null && !times().includes(settings.minutes);
    typeTime();
  }

  /** The storage was read again: brings the wanted pictures together with what is there now. */
  function takeOver(now, before) {
    const { slots: places, added } = Plan.reconcile(list.map(({ slot, digest, sending }) => ({ slot, digest: sending ? sending.digest : digest })),
      before, Plan.pictures(now));
    slots = now;
    const next = [];
    list.forEach((item, i) => {
      const { sending } = item;
      item.sending = null;
      next.push(...added.filter(p => p.at === i).map(entryOf));
      if (places[i] != null) {
        if (sending) Object.assign(item, { digest: sending.digest, saved: sending.look });   // it arrived just before the connection broke
        item.slot = places[i];
      } else if (!stored().some(p => p.slot === item.slot && p.digest === item.digest)) {
        if (!item.source) return;   // somebody else removed it
        Object.assign(item, { slot: null, digest: null, saved: null });
      }
      next.push(item);
    });
    next.push(...added.filter(p => p.at >= list.length).map(entryOf));
    if (added.length || next.length < list.length) note('Somebody else changed the pictures on this display. The list is up to date again.');
    list = next;
    if (!list.includes(chosen)) chosen = null;
  }

  // ---- while connected ------------------------------------------------------------------------

  /** Reads the battery and the buttons now and then, and what the screen shows. */
  async function watch() {
    const mine = ++watcher;
    let asked = Date.now();
    while (mine === watcher) {
      await pause(LOOK_MS);
      if (mine !== watcher || busy || document.hidden || Date.now() - usedAt > IN_USE_MS) continue;
      try {
        await inTurn(async check => {
          if (Date.now() - asked < ASK_MS) {
            const since = Date.now();
            let pressed = false;
            try { pressed = takeReadings(await request(() => OpenDisplayMsd.readAndDecodeFromBle(ble, device.msd))); } catch (e) { /* no answer */ }
            check();
            // Late or no answer: it was drawing, so there may be another picture on it.
            if (!pressed && Date.now() - since < LATE_MS) return;
          }
          // It does not answer while it draws; this request waits for the end of that.
          const status = await request(() => (device.tells ? ble.stores.slideshowInfo() : ble.stores.info(device.store.id)));
          asked = Date.now();
          if (device.tells) takeGlass(status);
          else {
            device.store = status;
            if (Plan.storeStatus(status) === 'no-card') throw new Error('The SD card was removed.');
          }
          render();
        });
      } catch (error) {
        if (mine === watcher && !busy) readDisplay();   // something about its storage changed
        return;
      }
    }
  }

  /** Battery and buttons. true when a button was pressed. */
  function takeReadings(read) {
    if (!read || read.error) return false;
    const gauge = read.bq27220Packed;
    const percent = gauge?.valid ? gauge.percent : read.batteryVoltage10mV > 0
      ? OpenDisplayBattery.voltageToPercent(read.batteryVoltage10mV * 10, device.power?.capacityEstimator) : null;
    const button = read.buttonBlock;
    const pressed = press && button && (button.pressed || button.pressCount)
      && (button.buttonId !== press.id || button.pressCount !== press.count);
    if (button) press = { id: button.buttonId, count: button.pressCount, at: pressed ? Date.now() : press?.at || 0 };
    if (pressed) {
      if (!device.tells) shown = null;   // it may have changed the picture
      setTimeout(render, 4100);
    }
    // Without a report of the display, the page knows the picture only until the next change.
    if (!device.tells && shown?.until < Date.now()) shown = null;
    if (pressed || percent !== battery) { battery = percent; render(); }
    return !!pressed;
  }

  const litButton = () => (press && Date.now() - press.at < 4000 ? press.id : null);

  // ---- sending --------------------------------------------------------------------------------

  /** Sends a drawn picture, to the screen or with `storeTarget` to a slot. */
  function send({ canvas, result }, extra) {
    const { display, scheme, frameLayout, codeMap4, driveModeIndex } = device;
    return new Promise((resolve, reject) => {
      ble.sendCanvasToDisplay(canvas, scheme, {
        ...wire(result), driveModeIndex, frameLayout, codeMap4, rotation: display.rotation, originalWidth: display.pixelWidth,
        originalHeight: display.pixelHeight, transmissionModes: display.transmissionModes, panelIcType: display.panelIcType, ...extra,
        onComplete: (ok, error) => (ok ? resolve() : reject(error || new Error('The display did not take the picture.')))
      }).catch(reject);
    });
  }
  const wire = result => ({ ditherIndices: result.indices, ditherWireMap: result.wireMap,
    unitCodes: result.unitCodesUsed ? result.wireMap.slice() : null });

  function checksum({ canvas, result }) {
    const { display, scheme, frameLayout, codeMap4 } = device;
    const { ditherIndices, ditherWireMap, unitCodes } = wire(result);
    return Plan.crc32(ble.encodeCanvasToByteData(canvas, scheme, display.rotation, display.pixelWidth, display.pixelHeight,
      display.panelIcType, ditherIndices, ditherWireMap, codeMap4, unitCodes, frameLayout));
  }

  const setSlot = (slot, state, digest) => { slots = slots.map(s => (s.slot === slot ? { slot, state, digest } : s)); };

  async function emptySlot(slot) {
    const { store } = device;
    const now = await request(() => ble.stores.inspectSlot(store, slot));
    if (now.state !== SLOT_STATE.FREE) await request(() => ble.stores.erase(store, now));
    setSlot(slot, SLOT_STATE.FREE, 0);
  }

  async function saveInSlot(item, slot, check) {
    const { store } = device;
    const drawn = await draw(item), wanted = lookOf(item);
    if (item.thumb?.look !== wanted) item.thumb = await thumbOf(drawn.canvas, wanted);
    check();
    item.sending = { digest: checksum(drawn), look: wanted };   // tells whether it arrived if the connection breaks at the end
    const there = await request(() => ble.stores.inspectSlot(store, slot));
    const plain = there.role === 0 && !there.fingerprint;
    if (there.state === SLOT_STATE.BAD || (there.state === SLOT_STATE.VALID && !plain)) await emptySlot(slot);
    await request(async () => {
      check();
      const free = await ble.stores.inspectSlot(store, slot);   // counts for one attempt
      await send(drawn, { storeTarget: { info: store, slot: free, guard: free.state === SLOT_STATE.VALID ? GUARD.EXACT : GUARD.EMPTY },
        onProgress: (sent, all) => { if (job) { job.part = all ? sent / all : 0; renderSave(); } } });
    }, true);
    const now = await request(() => ble.stores.inspectSlot(store, slot));
    if (now.state !== SLOT_STATE.VALID) throw new Error('The display could not keep a picture. Try again.');
    for (const other of list) if (other !== item && other.slot === slot) Object.assign(other, { slot: null, digest: null, saved: null });
    setSlot(slot, now.state, now.digest);
    Object.assign(item, { slot, digest: now.digest, saved: wanted, sending: null });
    const { name, look, light, source, thumb } = item;
    known.set(now.digest, { name, look, light, source, thumb });
    Previews.save(device.kind, now.digest, { name, look, light, source, thumb: thumb.blob });
  }

  /** Makes the storage ready for pictures, after asking. false: the answer was no. */
  async function prepareStorage(check) {
    const { stores } = ble, { id } = device.store;
    const info = device.store = await request(() => stores.info(id));
    const state = Plan.storeStatus(info);
    if (state === 'ready') return true;
    if (state !== 'setup' && state !== 'adopt') throw new Error('The picture storage can’t be used right now.');
    const what = Plan.storeName(info);
    const question = state === 'adopt' ? {
      title: `Use ${what} for your pictures?`,
      text: [`${device.name} doesn’t manage the pictures there yet. Pictures that are already there stay, and from then on this page can change and remove them.`],
      yes: 'Use it and save'
    } : {
      title: 'Set up the picture storage?',
      text: [
        `The picture storage in ${what} of ${device.name} ${{
          [STATE.BLANK]: 'has never been used for pictures.',
          [STATE.INCOMPATIBLE]: 'holds pictures that were saved with other settings or other firmware. With those the display could show them again.'
        }[info.state] || 'holds something that the display doesn’t recognize.'}`,
        `Setting it up erases ${{ [STATE.BLANK]: 'whatever may be there', [STATE.INCOMPATIBLE]: 'them' }[info.state] || 'it'} for good. Without the option below, traces of old data stay in this storage until new pictures overwrite them.`
      ],
      yes: 'Set up and save',
      option: 'Also erase all old data in the picture storage. This takes longer, for a large one several minutes.'
    };
    const answer = await dialog(question);
    if (!answer) return false;
    check();
    job.step = answer.checked ? 'Erasing the picture storage…' : 'Setting up the storage…';
    render();
    const now = await request(() => stores.info(id));
    if (now.state !== info.state || String(now.binding) !== String(info.binding) || Plan.storeStatus(now) !== state) throw new Error('The storage has changed meanwhile. Look at the list and save again.');
    if (state === 'adopt') await request(() => stores.adopt(now));
    else await stores.initialize(now, { confirmed: true, scrub: !!answer.checked });
    await readAgain(check);
    return true;
  }

  /** Reads the storage once more and brings the list up to date. */
  async function readAgain(check) {
    const before = stored(), storage = await readStorage(device, check);
    if (storage.problem) throw new Error(`${storage.problem.title}. ${storage.problem.text}`);
    Object.assign(device, storage);
    takeOver(storage.slots, before);
  }

  async function save() {
    if (busy || !linked || !unsaved()) return;
    busy = 'saving';
    failure = '';
    justSaved = false;
    chosen = null;
    job = { step: 'Getting ready…', total: 0, done: 0, part: 0, since: 0, stop: false, item: null, waiting: new Set(), sent: new Set() };
    note('');
    render();
    const mine = link;
    let restart = !device.apart && !stored().length;   // the display shows the first picture then
    try {
      const done = await inTurn(async check => {
        // Settings that can't be saved have to show before pictures are replaced.
        if (!device.apart && list.length && settingsChanged()) Plan.writeSettings(await request(readConfig), settings, device.target);
        if (!await prepareStorage(check)) return false;
        takeOver(await request(() => ble.stores.listSlots(device.store)), stored());
        const plan = Plan.arrange(slots, list.map(place));
        if (!plan.ok) throw new Error('The pictures on the display have changed, and these no longer fit. Look at the list and save again.');

        const order = [...list];
        const writes = plan.writes.map(({ item, slot }) => ({ item: order[item], slot }));
        Object.assign(job, { total: writes.length, since: Date.now(), waiting: new Set(writes.map(w => w.item)) });
        for (const { item, slot } of writes) {
          if (job.stop) return false;
          Object.assign(job, { step: '', item, part: 0 });
          job.waiting.delete(item);
          render();
          await saveInSlot(item, slot, check);
          job.sent.add(item);
          job.done++;
        }
        Object.assign(job, { item: null, part: 0 });
        for (const slot of plan.erases) {
          if (job.stop) return false;
          job.step = 'Removing old pictures…';
          render();
          await emptySlot(slot);
        }
        if (slideshowChanged()) {
          if (job.stop) return false;
          job.step = 'Saving the settings…';
          render();
          await saveSettings(check);
          restart = true;
        }
        return true;
      });
      justSaved = done && list.length > 0;
    } catch (error) {
      failure = mine === link ? error.message : LOST;
    }
    job = null;
    busy = '';
    render();
    if (failure && mine === link) {
      const why = failure;
      await readDisplay();
      if (!problem && unsaved()) failure = why;
      render();
    } else if (justSaved && restart) show(list[0]);
  }

  async function saveSettings(check) {
    const { stores } = ble;
    if (device.sources) {
      const status = await request(() => stores.slideshowInfo());
      await request(() => stores.configureSlideshow(status, SLIDESHOW_MODE.ORDERED, device.sources));
      device.sources = device.wanted = device.elsewhere = apartFrom = null;
    }
    if (settingsChanged()) {
      device.store = await request(() => stores.info(device.store.id));   // waits until it is done drawing
      const config = Plan.writeSettings(await request(readConfig), settings, device.target);
      check();
      await request(() => ble.writeConfig(config));
      device.reading = Plan.readSettings(await request(readConfig), device.target);
      onDevice = device.reading.now;
      untouched = { ...settings };
      if (settingsChanged()) throw new Error('The display did not keep the new settings. Try again.');
      await readAgain(check);
    }
  }

  // ---- showing one picture --------------------------------------------------------------------

  /** Shows a picture on the display right away: a saved one from its slot, any other by sending it. */
  async function show(item) {
    if (busy || !linked) return;
    busy = 'showing';
    render();
    const mine = link, until = onDevice?.minutes ? Date.now() + onDevice.minutes * 60000 : Infinity;
    try {
      await inTurn(async check => {
        const { store } = device;
        if (item.slot != null && !isChanged(item)) {
          const slot = await request(() => ble.stores.inspectSlot(store, item.slot));
          await request(() => ble.stores.display(store, slot));
          shown = { slot: item.slot, until };
          render();
          await pause(700);
          // The answer comes when the screen is done.
          const status = await (device.tells ? request(() => ble.stores.slideshowInfo()) : request(() => ble.stores.info(store.id)));
          if (device.tells) takeGlass(status); else device.store = status;
        } else {
          const drawn = await draw(item);
          check();
          device.store = await request(() => ble.stores.info(store.id));   // waits until it is done drawing
          shown = { name: item.name, thumb: item.thumb, until };
          render();
          await send(drawn);
        }
      });
    } catch (error) {
      shown = null;
      if (mine === link) note(`The display didn’t show the picture. ${error.message}`);
    } finally {
      if (busy === 'showing') busy = '';
      render();
    }
  }

  function step(by) {
    const pictures = stored(), at = pictures.findIndex(p => p.slot === shown?.slot);
    const next = pictures[at < 0 ? 0 : (at + by + pictures.length) % pictures.length];
    if (next) show(entryOf(next));
  }

  // ---- drawing the page -----------------------------------------------------------------------

  function render() {
    renderConnection();
    if (device) {
      renderPictures();
      renderNow();
      renderWhen();
    }
    renderSave();
  }

  const connecting = () => !linked && /^(Requesting|Found|Connecting|Reconnecting|Connected|The display is still)/.test(linkText);

  function renderConnection() {
    const card = !linked && !device;
    $('connectCard').hidden = card ? !$('unsupported').hidden : true;
    $('bar').hidden = card;
    $('work').hidden = $('saveBar').hidden = !device || !!problem;
    $('problem').hidden = card || !problem;
    if (card) {
      const button = $('connectButton'), trying = connecting();
      button.disabled = trying;
      put(button, !trying ? 'Connect' : /^Requesting/.test(linkText) ? 'Choose your display…' : 'Connecting…');
      put($('connectStatus'), trying && !/^The display/.test(linkText) || /^(Disconnected|No device selected)?$/.test(linkText) ? '' : linkText);
      return;
    }
    const about = linked ? ble.device?.name : device.name;
    put($('barName'), about || 'Your display');
    let text;
    if (!linked) text = /not in use|redrawing/.test(linkText) ? linkText : !connecting() ? 'Not connected.' : byItself ? 'Connection lost. Connecting again…' : 'Connecting…';
    else if (busy === 'reading') text = 'Reading the display…';
    else if (problem) text = 'Connected.';
    else if (busy === 'showing') text = 'Refreshing screen…';
    else if (late) text = 'The display is changing its picture. One moment…';
    else text = `Connected${battery != null ? `, battery ${battery}%` : ''}.`;
    put($('barDetail'), text);
    put($('barMore'), linked && device && !busy && !late && !problem ? `${describe()}.` : '');
    $('barDot').className = 'ss-dot' + (!linked ? ' is-off' : busy || late ? ' is-busy' : '');
    const button = $('barButton');
    put(button, linked ? 'Disconnect' : connecting() ? 'Connecting…' : 'Connect');
    button.disabled = !linked && connecting();
    button.classList.toggle('ss-btn--primary', !linked);

    const box = $('problem');
    if (problem && box.about !== problem) {
      box.about = problem;
      box.replaceChildren(make('strong', { textContent: problem.title }), make('p', { textContent: problem.text }));
      if (problem.action === TOOLBOX) box.append(make('p', {}, make('a', { href: '../toolbox/index.html', textContent: 'Open the Toolbox' })));
      const other = problem.action?.manage;
      if (other) box.append(make('button', { type: 'button', className: 'ss-btn', textContent: `Manage the pictures in ${Plan.storeName(other)}`,
        onclick: () => {
          apartFrom = { display: ble.device?.id, store: other.id };
          if (device?.id === ble.device?.id) device.wanted = other.id;
          readDisplay();
        } }), ' ');
      if (problem.action === AGAIN || other) box.append(make('button', { type: 'button', className: 'ss-btn', textContent: 'Try again', onclick: tryAgain }));
    }
  }

  /** A display that wants a key asks for it when the connection begins. */
  async function tryAgain() {
    if (ble.sec2Result !== 'failed') { readDisplay(); return; }
    byItself = false;
    await ble.disconnect();
    ble.connect('OD', { useCachedDevice: true }).catch(() => {});   // the status text tells
  }

  /** Colors and pixels only: from the whole millimeters in its settings, a 4.2″ display would come out as 4.1″. */
  function describe() {
    const colors = COLORS[device.scheme];
    return `${colors[0].toUpperCase()}${colors.slice(1)}, ${device.width} × ${device.height}`;
  }

  // The pictures: one tile each, kept as long as its picture is in the list.
  const tiles = new Map();
  const addTile = copy('addTemplate');
  const panel = copy('panelTemplate');
  const inPanel = selector => panel.querySelector(selector);

  function tileOf(item) {
    let tile = tiles.get(item);
    if (!tile) {
      tile = copy('tileTemplate');
      tile.item = item;
      tiles.set(item, tile);
    }
    return tile;
  }

  function chipOf(item, moved) {
    if (job) return job.sent.has(item) ? ['Sent', 'is-sent'] : item === job.item ? ['Sending', ''] : job.waiting.has(item) ? ['Waiting', 'is-quiet'] : ['', ''];
    if (item.slot == null) return ['New', ''];
    if (isChanged(item)) return ['Changed', ''];
    if (moved) return ['Moved', 'is-quiet'];
    return shown?.slot === item.slot ? ['On now', 'is-now'] : ['', ''];
  }

  const STORE_LABEL = info => { const name = Plan.storeName(info).slice(4); return name[0].toUpperCase() + name.slice(1); };

  function renderPictures() {
    const saving = busy === 'saving', any = list.length > 0;
    const left = slots.filter(s => s.state !== SLOT_STATE.MEMBER).length - list.length;
    $('work').style.setProperty('--ss-ratio', `${device.width} / ${device.height}`);
    put($('picturesText'), device.apart ? `Pictures in ${Plan.storeName(device.store)}. The slideshow doesn’t show them.`
      : !any ? (stored().length ? 'No pictures in the slideshow.' : 'Nothing on the display yet.')
      : settings.shuffle ? 'Your display shows them in a random order.' : 'Your display shows them in this order.');
    put($('room'), any ? (left > 0 ? `Room for ${left} more` : 'No room for more') : '');
    $('empty').hidden = any;
    $('grid').hidden = !any;
    put($('emptyText'), `They are cropped to fit and converted to ${COLORS[device.scheme]}, right here in your browser.`);
    put($('emptyRoom'), `This display has room for ${left}.`);

    const { store, sources, alsoPlaying, choices, elsewhere, apart, tells } = device;
    $('storage').hidden = choices.length < 2;
    pills($('stores'), choices.map(info => [info.id, STORE_LABEL(info)]), pickStorage);
    press1($('stores'), store.id);
    for (const pill of $('stores').children) pill.disabled = !linked || !!busy;
    const hint = choices.length < 2 && sources && store.backend !== BACKEND.SD ? `There’s no SD card in this display, so the pictures go to ${Plan.storeName(store)}.`
      : alsoPlaying ? `The slideshow also plays ${Plan.count(alsoPlaying.count, 'picture')} on ${alsoPlaying.where}. This page doesn’t show ${alsoPlaying.count === 1 ? 'it' : 'them'}.` : '';
    $('storeHint').hidden = !hint;
    put($('storeHint'), hint);
    $('openHint').hidden = device.claimed;
    const isSet = !apart && !sources;   // the slideshow already plays from here
    $('play').hidden = isSet;
    if (!isSet) {
      $('playBox').checked = !apart;
      $('playBox').disabled = !tells || !!busy;
      put($('playHint'), !tells ? (elsewhere ? `The slideshow of this display can only play from ${Plan.storeName(elsewhere)}.` : 'The slideshow of this display can’t play from this memory.')
        : apart ? 'The slideshow stays as it is. You only change the pictures in this memory.' : `After saving, it plays from here${elsewhere ? ` instead of ${Plan.storeName(elsewhere)}` : ''}.`);
    }

    const moved = Plan.movedItems(list.map(item => item.slot));
    const nodes = [];
    list.forEach((item, i) => {
      const tile = tileOf(item), title = item.name || `Picture ${i + 1}`, [chip, look] = chipOf(item, moved.has(i));
      const image = tile.querySelector('img');
      if (item.thumb && image.src !== item.thumb.url) image.src = item.thumb.url;
      image.hidden = !item.thumb;
      tile.querySelector('.ss-tile__none').hidden = !!item.source;
      put(tile.querySelector('.ss-number'), String(i + 1));
      put(tile.querySelector('.ss-tile__name'), title);
      const label = tile.querySelector('.ss-chip');
      put(label, chip);
      label.className = `ss-chip ${look}`;
      tile.disabled = saving;
      tile.setAttribute('aria-pressed', String(item === chosen));
      tile.setAttribute('aria-label', [`Picture ${i + 1}`, item.name || 'no preview', chip].filter(Boolean).join(', '));
      nodes.push(tile);
      if (item === chosen) nodes.push(panel);
    });
    for (const item of tiles.keys()) if (!list.includes(item)) tiles.delete(item);
    if (!saving && left > 0) nodes.push(addTile);
    arrangeNodes($('grid'), nodes);
    renderPanel();
  }

  /** Puts nodes in this order and leaves those alone that are in place, so that the focus stays. */
  function arrangeNodes(parent, nodes) {
    const focused = document.activeElement, wanted = new Set(nodes);
    for (const node of [...parent.children]) if (!wanted.has(node)) node.remove();
    nodes.forEach((node, i) => { if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null); });
    if (focused !== document.activeElement && parent.contains(focused)) focused.focus({ preventScroll: true });
  }

  function renderPanel() {
    if (!chosen) return;
    const i = list.indexOf(chosen), can = linked && !busy;
    put(inPanel('#panelTitle'), `Picture ${i + 1}${chosen.name ? `: ${chosen.name}` : ''}`);
    inPanel('[data-do=earlier]').disabled = i === 0;
    inPanel('[data-do=later]').disabled = i === list.length - 1;
    inPanel('[data-if=known]').hidden = !chosen.source;
    inPanel('[data-if=unknown]').hidden = !!chosen.source;
    panel.querySelectorAll('[data-do=show]').forEach(button => { button.disabled = !can; });
    press1(inPanel('[data-looks]'), chosen.look);
    const range = inPanel('input[type=range]');
    if (Number(range.value) !== chosen.light) range.value = chosen.light;
    range.setAttribute('aria-valuetext', `${chosen.light}%`);
    if (chosen.source) paintPanel();
  }

  let painting = false;
  /** The large preview, always of the newest look. */
  async function paintPanel() {
    const canvas = inPanel('canvas');
    if (canvas.item !== chosen) Object.assign(canvas, { width: device.width, height: device.height, item: chosen, look: '' });   // empties it
    if (painting) return;
    painting = true;
    try {
      while (chosen?.source && canvas.look !== lookOf(chosen)) {
        const item = chosen, look = lookOf(item);
        const { canvas: drawn } = await draw(item);
        if (item !== chosen) continue;
        canvas.look = look;
        shrink(drawn, canvas, Math.round(canvas.clientWidth * devicePixelRatio) || drawn.width);
        canvas.setAttribute('aria-label', `Preview of ${item.name}`);
        await pause(0);
      }
    } catch (error) {
      console.warn('Slideshow preview:', error);
    } finally { painting = false; }
  }

  function renderNow() {
    const pictures = stored(), at = pictures.findIndex(p => p.slot === shown?.slot);
    const look = at >= 0 ? known.get(pictures[at].digest) : shown;
    const drawing = busy === 'showing';
    if (!job) $('nowCard').hidden = !pictures.length && !shown;
    $('nowCard').classList.toggle('is-busy', drawing);
    const image = $('nowPicture');
    image.hidden = !look?.thumb;
    $('nowNone').hidden = !!look?.thumb;
    if (look?.thumb && image.src !== look.thumb.url) image.src = look.thumb.url;
    image.alt = look?.name || '';
    put($('nowText'), drawing ? 'Refreshing screen…' : at >= 0 ? `Picture ${at + 1} of ${pictures.length}`
      : shown ? 'A picture you haven’t saved.' : 'This page can’t tell which picture it is.');
    const back = $('backButton'), forward = $('forwardButton');
    back.hidden = at < 0 || pictures.length < 2;
    forward.hidden = !pictures.length || (at >= 0 && pictures.length < 2);
    put(forward, at < 0 ? 'Show picture 1' : 'Next');
    back.disabled = forward.disabled = !linked || !!busy;
  }

  const times = () => (settings.sleep ? [10, 30, 60, 720] : [10, 30, 60, 1440]);

  /** A row of buttons of which one is pressed. */
  function pills(box, choices, pick) {
    const key = JSON.stringify(choices);
    if (box.key === key) return;
    box.key = key;
    box.replaceChildren(...choices.map(([value, label]) => {
      const pill = make('button', { type: 'button', className: 'ss-pill', textContent: label, onclick: () => pick(value) });
      pill.value = String(value);
      return pill;
    }));
  }
  function press1(box, value) {
    for (const pill of box.children) pill.setAttribute('aria-pressed', String(pill.value === String(value)));
  }

  function pickSettings(patch) {
    settings = { ...settings, ...patch };
    checkSettings();
    edited();
  }

  function checkSettings() {
    const { minutes, next, prev } = settings;
    wrong = Number.isNaN(minutes) || minutes > Plan.maxMinutes(settings.sleep) ? `Enter a whole number, up to ${Plan.duration(Plan.maxMinutes(settings.sleep))}.`
      : minutes == null && next == null && prev == null ? 'Pick a time, or a button on the display.'
        : minutes == null && settings.sleep && !device.reading.deepSleep.buttonsWake ? 'Pick a time. The buttons can’t wake this display.' : '';
  }

  /** Fills the fields for a time of one's own. */
  function typeTime() {
    const minutes = settings.minutes || 45, hours = minutes >= 60 && minutes % 60 === 0;
    $('otherNumber').value = hours ? minutes / 60 : Math.round(minutes * 10) / 10;
    $('otherUnit').value = hours ? '60' : '1';
  }
  function readTime() {
    const minutes = Number($('otherNumber').value) * Number($('otherUnit').value);
    pickSettings({ minutes: Number.isInteger(minutes) && minutes >= 1 && minutes <= Plan.maxMinutes(settings.sleep) ? minutes : NaN });
  }

  function pickTime(value) {
    otherTime = value === 'other';
    if (!otherTime) { pickSettings({ minutes: value === 'never' ? null : value }); return; }
    if (!settings.minutes) settings.minutes = 45;
    typeTime();
    readTime();
    $('otherNumber').focus();
  }

  function pickSleep(sleep) {
    const tooLong = settings.minutes > Plan.maxMinutes(sleep);
    if (tooLong) otherTime = false;
    settings = { ...settings, sleep, ...(tooLong ? { minutes: 720 } : {}) };
    // 12 hours has a button of its own only with deep sleep.
    if (settings.minutes && !otherTime && !times().includes(settings.minutes)) { otherTime = true; typeTime(); }
    if (otherTime) readTime(); else pickSettings({});
  }

  /** What the deep sleep means for whoever uses the display. */
  function sleepText() {
    const { reading } = device, { possible, buttonsWake } = reading.deepSleep;
    if (!possible) return 'Only on battery or solar power. This display is set to USB power, which you can change in the Toolbox.';
    if (!settings.sleep) return 'Saves the most battery, but the display can’t be reached while it sleeps.';
    if (reading.sleeps && !reading.works && settings.minutes) return 'The display sleeps in between, and that stops the timer it has now. Saving fixes this.';
    return `The display can’t be reached while it sleeps. To change something here later, ${reading.buttons.length && buttonsWake ? 'press a button on it first' : 'connect right after it has changed the picture'}.`;
  }

  function renderWhen() {
    $('when').hidden = device.apart;
    const { reading } = device, { minutes, shuffle } = settings, saving = busy === 'saving';
    const label = m => (m < 60 ? `${m} min` : m === 1440 ? '1 day' : Plan.duration(m));
    pills($('every'), [...times().map(m => [m, label(m)]), ['other', 'Other'], ...(reading.buttons.length ? [['never', 'Never']] : [])], pickTime);
    press1($('every'), otherTime ? 'other' : minutes ?? 'never');
    $('other').hidden = !otherTime;
    put($('everyHint'), Number.isNaN(minutes) ? wrong : Plan.intervalHint(minutes, list.length));
    $('sleep').hidden = !reading.deepSleep;
    if (reading.deepSleep) {
      $('sleepBox').checked = settings.sleep;
      put($('sleepHint'), sleepText());
    }

    pills($('order'), [[false, 'In order'], [true, 'Shuffled']], value => pickSettings({ shuffle: value }));
    press1($('order'), shuffle);
    put($('orderHint'), shuffle ? 'Every picture comes once, then in a new random order.' : 'After the last picture it starts again.');

    const ids = [...new Set([...reading.buttons.map(b => b.id), settings.next, settings.prev].filter(id => id != null))].sort((a, b) => a - b);
    $('buttons').hidden = !ids.length;
    for (const [select, field] of [[$('nextSelect'), 'next'], [$('prevSelect'), 'prev']]) {
      const key = JSON.stringify([ids, reading.buttons]);
      if (select.key !== key) {
        select.key = key;
        select.replaceChildren(...ids.map(id => make('option', { value: String(id), textContent: `Button ${id + 1}${isTaken(id) ? ' (does something else)' : ''}`, disabled: isTaken(id) })),
          make('option', { value: '', textContent: 'Not used' }));
      }
      select.value = settings[field] == null ? '' : String(settings[field]);
      select.parentElement.classList.toggle('is-lit', litButton() != null && settings[field] === litButton());
    }
    put($('buttonsHint'), litButton() != null ? `That was button ${litButton() + 1}.` : 'Not sure which is which? Press one on the display and it lights up here.');
    $('customHint').hidden = !reading.custom;
    for (const field of $('when').querySelectorAll('button, input, select')) field.disabled = saving;
    if (!reading.deepSleep?.possible) $('sleepBox').disabled = true;
  }
  const isTaken = id => device.reading.buttons.some(b => b.id === id && b.taken);

  function pickButton(field, value) {
    const id = value === '' ? null : Number(value), other = field === 'next' ? 'prev' : 'next';
    // A button does one thing: choosing the one of the other field swaps the two.
    pickSettings({ [field]: id, ...(id != null && settings[other] === id ? { [other]: settings[field] } : {}) });
  }

  function renderSave() {
    const bar = $('saveBar'), undo = $('undoButton'), button = $('saveButton');
    if (!device) return;
    let title, hint, label = 'Save to display', ready = false;
    if (job) {
      const { step, total, done, part, since, stop } = job;
      title = stop ? 'Stopping after this picture…' : step || `Sending picture ${Math.min(done + 1, total)} of ${total}`;
      hint = `Keep this page open and the display close by.${timeLeft(total, done, part, since)}`;
      label = total && !step ? `Sending… ${Math.floor((done + part) / total * 100)}%` : 'Saving…';
      button.style.setProperty('--ss-done', `${total ? (done + part) / total * 100 : 0}%`);
    } else {
      const what = changes(), any = list.length > 0, bad = wrong && any && !device.apart;
      if (failure && what.length) [title, hint] = ['Not everything is saved yet', `${failure}${!linked ? ' Connect it again and save the rest.' : failure === LOST ? ' Save again to send the rest.' : ''}`];
      else if (bad) [title, hint] = ['When shall the picture change?', wrong];
      else if (what.length) [title, hint] = [`Not on the display yet: ${what.join(', ')}`, hintFor(any)];
      else if (justSaved) [title, hint] = [device.apart || list.length < 2 ? 'Saved' : settings.minutes ? 'Saved. The slideshow is running.' : 'Saved. The buttons change the picture.', 'You can close this page now.'];
      else if (!any) [title, hint] = ['Add at least one picture', `Then you can save ${device.apart ? 'it' : 'the slideshow'} to the display.`];
      else [title, hint] = ['Everything is saved', 'Your changes will be listed here.'];
      if (adding) hint = 'Opening your pictures…';
      ready = what.length > 0 && linked && !busy && !adding && !bad;
    }
    put($('saveTitle'), title);
    put($('saveHint'), hint);
    bar.classList.toggle('is-failed', !job && !!failure && unsaved());
    bar.classList.toggle('is-idle', !job && !unsaved());
    undo.hidden = !job && !unsaved();
    undo.disabled = job ? job.stop || !job.total : !!busy;
    put(undo, job ? 'Cancel' : 'Discard');
    put(button, label);
    button.disabled = !ready;
    button.classList.toggle('is-sending', !!job);
  }

  function hintFor(any) {
    if (!linked) return 'Connect the display to save this.';
    if (!any) return 'The display then has no pictures left. It keeps showing the current one.';
    const plan = Plan.arrange(slots, list.map(place));
    const fresh = list.filter(item => place(item).slot == null).length, again = plan.ok ? plan.writes.length - fresh : 0;
    return [again > 0 && `For this order, ${Plan.count(again, fresh ? 'more picture' : 'picture')} ${again === 1 ? 'is' : 'are'} sent again.`,
      device.apart ? 'The slideshow stays as it is.' : !stored().length || !onDevice ? 'The slideshow then starts with picture 1.' : settingsChanged() ? 'The slideshow then starts again with picture 1.'
        : 'Nothing is sent before you save.'].filter(Boolean).join(' ');
  }

  /** From the pictures sent so far; the first one takes as long as it takes. */
  function timeLeft(total, done, part, since) {
    if (!done || done >= total) return '';
    const minutes = (Date.now() - since) / (done + part) * (total - done - part) / 60000;
    return minutes < 1 ? ' Less than a minute left.' : ` About ${Plan.count(Math.round(minutes), 'minute')} left.`;
  }

  function discard() {
    if (job) { job.stop = true; renderSave(); return; }
    list = stored().map(entryOf);
    chosen = null;
    startSettings();
    if (device.sources) pickPlay(false);   // the slideshow stays where it is
    else edited();
  }

  // ---- what people do on the page -------------------------------------------------------------

  let replacing = null;
  function choose(instead = null) {
    replacing = instead;
    $('files').multiple = !instead;
    $('files').value = '';
    $('files').click();
  }

  function wireUp() {
    $('connectButton').onclick = connect;
    $('barButton').onclick = () => { if (linked) ble.disconnect(); else connect(); };
    $('chooseButton').onclick = addTile.onclick = () => choose();
    $('files').onchange = event => add([...event.target.files], replacing);
    $('backButton').onclick = () => step(-1);
    $('playBox').onchange = event => pickPlay(event.target.checked);
    $('sleepBox').onchange = event => pickSleep(event.target.checked);
    $('forwardButton').onclick = () => step(1);
    $('saveButton').onclick = save;
    $('undoButton').onclick = discard;
    $('askNo').onclick = () => $('ask').close('');
    $('otherNumber').oninput = $('otherUnit').onchange = readTime;
    $('nextSelect').onchange = event => pickButton('next', event.target.value);
    $('prevSelect').onchange = event => pickButton('prev', event.target.value);

    pills(inPanel('[data-looks]'), Object.entries(LOOKS).map(([id, { label }]) => [id, label]), look => restyle({ look }));
    inPanel('input[type=range]').oninput = event => restyle({ light: Number(event.target.value) });
    panel.onclick = event => {
      const what = event.target.closest('[data-do]')?.dataset.do, item = chosen, at = list.indexOf(item);
      if (what === 'earlier') move(item, at - 1);
      if (what === 'later') move(item, at + 1);
      if (what === 'show') show(item);
      if (what === 'replace') choose(item);
      if (what === 'remove') {
        setList(list.filter(other => other !== item));
        (tiles.get(list[Math.min(at, list.length - 1)]) || $('chooseButton')).focus();
      }
    };

    $('grid').addEventListener('click', event => {
      const tile = event.target.closest('.ss-tile');
      if (!tile) return;
      chosen = chosen === tile.item ? null : tile.item;
      render();
    });

    // Pictures are ordered by dragging, or with the arrows in their settings; files can be dropped anywhere on the card.
    const card = $('pictures');
    let dragged = null;
    const over = tile => { for (const other of tiles.values()) other.classList.toggle('is-target', other === tile); };
    const isFile = event => event.dataTransfer?.types.includes('Files');
    const end = () => {
      if (dragged) tiles.get(dragged)?.classList.remove('is-dragged');
      dragged = null;
      over(null);
      card.classList.remove('is-target');
    };
    card.addEventListener('dragstart', event => {
      const tile = event.target.closest?.('.ss-tile');
      if (!tile) return;
      dragged = tile.item;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', tile.item.name);
      tile.classList.add('is-dragged');
    });
    card.addEventListener('dragover', event => {
      if (busy === 'saving' || !(dragged || isFile(event))) return;
      event.preventDefault();
      if (dragged) { const tile = event.target.closest('.ss-tile'); over(tile?.item === dragged ? null : tile); } else card.classList.add('is-target');
    });
    card.addEventListener('dragleave', event => { if (!card.contains(event.relatedTarget)) { over(null); card.classList.remove('is-target'); } });
    card.addEventListener('dragend', end);
    card.addEventListener('drop', event => {
      if (busy === 'saving' || !(dragged || isFile(event))) return;
      event.preventDefault();
      const item = dragged, tile = event.target.closest('.ss-tile');
      end();
      if (item) { if (tile) move(item, list.indexOf(tile.item)); } else add([...event.dataTransfer.files]);
    });
    // A file that misses the card must not replace the page.
    for (const type of ['dragover', 'drop']) window.addEventListener(type, event => { if (isFile(event)) event.preventDefault(); });

    for (const type of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(type, () => { usedAt = Date.now(); }, { passive: true });
    window.addEventListener('beforeunload', event => { if (job || losesWork()) event.preventDefault(); });
  }

  function restyle(patch) {
    Object.assign(chosen, patch);
    sketch(chosen);
    edited();
  }

  /** In a browser without Bluetooth: which one to use instead. */
  function checkBrowser() {
    const browser = OpenDisplayBrowser, reason = browser.getWebBluetoothBlockReason(), box = $('unsupported');
    if (!reason) return;
    const name = browser.isEdge() ? 'Edge' : 'Chrome', machine = browser.isAndroid() ? 'phone' : 'computer';
    const [title, text] = {
      'ios-safari': ['iPhone and iPad browsers can’t use Bluetooth.', 'Open this page in the free Bluefy browser instead.'],
      insecure: ['Bluetooth only works on a secure connection.', 'Open this page with https:// in the address bar.'],
      'chromium-disabled': navigator.brave
        ? ['Brave turns Web Bluetooth off by default.', 'Turn on “Web Bluetooth API” in brave://flags, restart Brave and reload this page. Or open this page in Chrome or Edge.']
        : [`Bluetooth is blocked in ${name}.`, `In ${name}’s settings, go to Privacy and security → Site settings → Bluetooth and allow sites to ask. Also make sure Bluetooth is turned on for your ${machine}.`]
    }[reason] || [`${browser.isFirefox() ? 'Firefox' : 'This browser'} can’t use Bluetooth.`,
      `Open this page in Chrome or Edge${browser.isAndroid() ? '' : ' on your computer or on an Android phone'}.`];
    box.replaceChildren(make('strong', { textContent: title }), make('p', { textContent: text }));
    if (reason === 'ios-safari') {
      box.append(make('p', {}, make('a', { href: 'https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055', target: '_blank', rel: 'noopener', textContent: 'Get Bluefy from the App Store' })));
    }
    box.hidden = false;
  }

  wireUp();
  checkBrowser();
  if ($('unsupported').hidden) makeClient();
  render();
})();
