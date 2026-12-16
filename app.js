/* Baustellen-App (Fassung 1): Baustellenpaket oeffnen, Grundrisspunkte bewerten, Baustellenergebnis speichern.
   Vertrag: FORMAT.md. Kein Build, keine Bibliothek. Alles Lokale liegt in IndexedDB (Paket, Bilder, Aenderungen). */
'use strict';
(function () {

  var APP_VERSION = '1.1.0';
  var FORMAT_PAKET = 'Baustellendashboard-Baustellenpaket';
  var FORMAT_ERGEBNIS = 'Baustellendashboard-Baustellenergebnis';
  var NAME_KEY = 'baustelle.erfasstVon';
  // Ergebnis: Version 2 nur, wenn Notizen dabei sind (16.12.2026) - ohne Notizen bleibt es Version 1, die auch ein
  // Dashboard vor 2.1.11 liest. Pakete der Version 1 und 2 werden gelesen.

  // ------------------------------------------------------------------ Zustand
  var zustand = {
    name: '',
    paket: null,                 // Paket ohne Bilddaten (Bilder liegen als Blob in IndexedDB)
    index: null,                 // Nachschlagetabellen zum Paket
    schema: null,                // ausgewertetes Bewertungsschema
    aenderungen: new Map(),      // PunktId -> Aenderung
    notizen: new Map(),          // Id -> eigene Notiz auf dem Plan (vor Ort gesetzt)
    notizModus: null,            // null | { art: 'neu' } | { art: 'verschieben', id }
    ergebnis: { anzahl: 0, zuletzt: null },
    ansicht: 'start',
    auswahlId: null,
    entwurf: null
  };
  var db = null;
  var bl = null;                 // Verweise auf Elemente des Bewertungsblatts

  var ansicht = {                // Plananzeige
    plan: null, seite: null, B: 1, H: 1, s: 1, tx: 0, ty: 0, vw: 0, vh: 0, fit: 1,
    ganz: true, marken: [], notizMarken: [], sichtbarFuer: null, bildUrl: null, laden: 0, key: null
  };

  // ------------------------------------------------------------------ kleine Helfer
  function $(id) { return document.getElementById(id); }

  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var kind = arguments[i];
      if (kind === null || kind === undefined || kind === false) continue;
      el.append(kind.nodeType ? kind : document.createTextNode(String(kind)));
    }
    return el;
  }

  function rund(v) { return Math.round(v * 1000) / 1000; }
  function rund4(v) { return Math.round(v * 10000) / 10000; }
  function pctText(w) { return String(Math.round(w * 1000) / 10).replace('.', ','); }
  function formatWert(w) { return (w === null || w === undefined) ? '–' : pctText(w) + ' %'; }
  function zwei(n) { return (n < 10 ? '0' : '') + n; }

  function isoJetzt() {
    var d = new Date();
    return d.getFullYear() + '-' + zwei(d.getMonth() + 1) + '-' + zwei(d.getDate()) + 'T' +
      zwei(d.getHours()) + ':' + zwei(d.getMinutes()) + ':' + zwei(d.getSeconds());
  }
  function isoTeile(iso) {
    var m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(String(iso || ''));
    return m ? { j: m[1], mo: m[2], t: m[3], h: m[4], mi: m[5] } : null;
  }
  function datumZeit(iso) {
    var t = isoTeile(iso);
    return t ? t.t + '.' + t.mo + '.' + t.j + ' ' + t.h + ':' + t.mi : String(iso || '');
  }
  function dateiStempel(iso) {
    var t = isoTeile(iso);
    return t ? t.j + '-' + t.mo + '-' + t.t + '_' + t.h + t.mi : 'unbekannt';
  }
  function dateiSicher(s) { return String(s).replace(/[\\/:*?"<>|\s]+/g, '_'); }
  function sKey(planId, seite) { return planId + '|' + seite; }

  // ------------------------------------------------------------------ Hinweise und Dialoge
  var hinweisZeit = null;
  function hinweisZeigen(text, art, ms) {
    var el = $('hinweis');
    el.textContent = text;
    el.className = art === 'fehler' ? 'fehler' : '';
    el.hidden = false;
    clearTimeout(hinweisZeit);
    hinweisZeit = setTimeout(function () { el.hidden = true; }, ms || (art === 'fehler' ? 7000 : 3500));
  }

  function modalZeigen(bauer, schliessbar) {
    return new Promise(function (ok) {
      var wurzel = $('modal');
      wurzel.replaceChildren();
      var dlg = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true' });
      function schliessen(wert) {
        wurzel.hidden = true;
        wurzel.replaceChildren();
        wurzel.onclick = null;
        ok(wert);
      }
      wurzel.onclick = schliessbar ? function (e) { if (e.target === wurzel) schliessen(undefined); } : null;
      bauer(dlg, schliessen);
      wurzel.append(dlg);
      wurzel.hidden = false;
      var fokus = dlg.querySelector('input,textarea');
      if (fokus) setTimeout(function () { fokus.focus(); }, 50);
    });
  }

  function frage(titel, text, jaText, neinText) {
    return modalZeigen(function (dlg, zu) {
      dlg.append(h('h2', { text: titel }), h('p', { text: text }),
        h('div', { class: 'knoepfe' },
          h('button', { class: 'knopf', type: 'button', text: neinText || 'Abbrechen', onclick: function () { zu(false); } }),
          h('button', { class: 'knopf haupt', type: 'button', text: jaText || 'OK', onclick: function () { zu(true); } })));
    });
  }

  function meldung(titel, text) {
    return modalZeigen(function (dlg, zu) {
      dlg.append(h('h2', { text: titel }), h('p', { text: text }),
        h('div', { class: 'knoepfe' }, h('button', { class: 'knopf haupt', type: 'button', text: 'OK', onclick: function () { zu(true); } })));
    });
  }

  function fehlerZeigen(titel, e) {
    var text = (e && e.message) ? e.message : String(e);
    if (window.console) console.error(titel, e);
    return meldung(titel, text);
  }

  function namenFragen(erzwingen) {
    return modalZeigen(function (dlg, zu) {
      var feld = h('input', { class: 'feld', type: 'text', value: zustand.name, autocomplete: 'name', placeholder: 'Vor- und Nachname', maxlength: '80' });
      var fehler = h('div', { class: 'fehlertext', hidden: true, text: 'Bitte einen Namen eingeben.' });
      function ok() {
        var n = feld.value.trim();
        if (!n) { fehler.hidden = false; feld.focus(); return; }
        zustand.name = n;
        try { localStorage.setItem(NAME_KEY, n); } catch (e) { /* privater Modus: Name gilt nur bis zum Schliessen */ }
        zu(n);
      }
      feld.addEventListener('keydown', function (e) { if (e.key === 'Enter') ok(); });
      dlg.append(h('h2', { text: 'Wer erfasst?' }),
        h('p', { class: 'grau', text: 'Der Name steht in der Ergebnisdatei („Erfasst von“). Er wird einmal abgefragt und lässt sich im Menü ändern.' }),
        feld, fehler,
        h('div', { class: 'knoepfe' },
          erzwingen ? null : h('button', { class: 'knopf', type: 'button', text: 'Abbrechen', onclick: function () { zu(null); } }),
          h('button', { class: 'knopf haupt', type: 'button', text: 'Speichern', onclick: ok })));
    });
  }

  // ------------------------------------------------------------------ IndexedDB
  function dbOeffnen() {
    return new Promise(function (ok, fehler) {
      if (!window.indexedDB) { fehler(new Error('Dieser Browser kann nichts lokal speichern (IndexedDB fehlt).')); return; }
      var r = indexedDB.open('baustelle', 2);
      r.onupgradeneeded = function () {
        var d = r.result;
        function neu(name, opt) { if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, opt); }
        neu('paket');
        neu('bilder');
        neu('aenderungen', { keyPath: 'PunktId' });
        neu('meta');
        neu('notizen', { keyPath: 'Id' });   // Version 2 (16.12.2026)
      };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { fehler(r.error || new Error('Lokaler Speicher lässt sich nicht öffnen.')); };
    });
  }
  function anfrage(req) {
    return new Promise(function (ok, f) { req.onsuccess = function () { ok(req.result); }; req.onerror = function () { f(req.error); }; });
  }
  function dbLesen(store, key) { return anfrage(db.transaction(store).objectStore(store).get(key)); }
  function dbAlle(store) { return anfrage(db.transaction(store).objectStore(store).getAll()); }
  function dbSchreiben(stores, fn) {
    return new Promise(function (ok, f) {
      var t = db.transaction(stores, 'readwrite');
      t.oncomplete = function () { ok(); };
      t.onerror = function () { f(t.error); };
      t.onabort = function () { f(t.error || new Error('Speichern abgebrochen.')); };
      fn(t);
    });
  }
  function speicherFehler(e) {
    if (e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''))) {
      return new Error('Auf dem Gerät ist nicht genug Speicherplatz frei, um das Paket zu sichern.');
    }
    return e;
  }

  // ------------------------------------------------------------------ Paket pruefen und indexieren
  function dataUrlZuBlob(url) {
    var komma = url.indexOf(',');
    var kopf = url.slice(5, komma);               // nach "data:"
    var typ = kopf.split(';')[0] || 'image/jpeg';
    var daten = url.slice(komma + 1);
    var bin = atob(daten);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: typ });
  }

  function pruefePaket(p) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Die Datei enthält kein Baustellenpaket.');
    if (p.Format === FORMAT_ERGEBNIS) throw new Error('Das ist ein Baustellenergebnis, kein Baustellenpaket. Bitte die Paketdatei („…_Baustelle_….json“ ohne „Ergebnis“) öffnen.');
    if (p.Format !== FORMAT_PAKET) throw new Error('Das ist keine Baustellenpaket-Datei (Format: ' + (p.Format ? '„' + p.Format + '“' : 'fehlt') + ').');
    if (p.Version !== 1 && p.Version !== 2) {
      if (typeof p.Version === 'number' && p.Version > 2) throw new Error('Das Paket hat die Version ' + p.Version + '. Diese App versteht Version 1 und 2. Bitte die App aktualisieren (neu laden).');
      throw new Error('Unbekannte Paketversion: ' + p.Version + '. Diese App versteht Version 1 und 2.');
    }
    if (p.Notizen !== undefined && p.Notizen !== null && !Array.isArray(p.Notizen)) throw new Error('„Notizen“ muss eine Liste sein.');
    (p.Notizen || []).forEach(function (n, i) {
      if (!n || typeof n.PlanId !== 'string' || typeof n.Seite !== 'number' || typeof n.X !== 'number' || typeof n.Y !== 'number')
        throw new Error('Notiz ' + (i + 1) + ' im Paket hat keinen Plan, keine Seite oder keine Lage.');
    });
    if (typeof p.PaketId !== 'string' || !p.PaketId) throw new Error('Im Paket fehlt die PaketId.');
    if (!p.Bauvorhaben || typeof p.Bauvorhaben.Nummer !== 'string') throw new Error('Im Paket fehlt Bauvorhaben.Nummer.');
    ['Positionen', 'Plaene', 'Punkte'].forEach(function (k) {
      if (!Array.isArray(p[k])) throw new Error('Im Paket fehlt die Liste „' + k + '“.');
    });
    if (p.Bewertungsschema !== undefined && p.Bewertungsschema !== null && !Array.isArray(p.Bewertungsschema)) throw new Error('„Bewertungsschema“ muss eine Liste sein.');
    p.Positionen.forEach(function (x, i) {
      if (!x || typeof x.Id !== 'string') throw new Error('Position ' + (i + 1) + ' hat keine Id.');
    });
    p.Plaene.forEach(function (pl, i) {
      if (!pl || typeof pl.Id !== 'string' || !Array.isArray(pl.Seiten)) throw new Error('Plan ' + (i + 1) + ' ist unvollständig (Id oder Seiten fehlen).');
      pl.Seiten.forEach(function (s) {
        var wo = 'Plan „' + pl.Name + '“, Seite ' + s.Seite;
        if (typeof s.Seite !== 'number') throw new Error(wo + ': Seitennummer fehlt.');
        if (!(s.Breite > 0) || !(s.Hoehe > 0)) throw new Error(wo + ': Breite/Höhe fehlen.');
        if (typeof s.Bild !== 'string' || s.Bild.indexOf('data:') !== 0 || s.Bild.indexOf(',') < 0) throw new Error(wo + ': das Bild fehlt oder ist kein Data-URL.');
      });
    });
    p.Punkte.forEach(function (pt, i) {
      if (!pt || typeof pt.Id !== 'string' || typeof pt.PlanId !== 'string') throw new Error('Punkt ' + (i + 1) + ' hat keine Id oder keinen Plan.');
      if (typeof pt.Seite !== 'number' || typeof pt.X !== 'number' || typeof pt.Y !== 'number') throw new Error('Punkt ' + (i + 1) + ' hat keine gültige Seite oder Lage.');
      if (pt.Wert !== null && pt.Wert !== undefined && typeof pt.Wert !== 'number') throw new Error('Punkt ' + (i + 1) + ': Wert ist keine Zahl.');
    });
  }

  function schemaAuswerten(zeilen) {
    var ergebnis = { ausgang: 100, zeilen: [] };
    var ausgangGefunden = false;
    (zeilen || []).forEach(function (roh) {
      var text = String(roh).trim();
      if (!text) return;
      var abzug = /(^|\s)[−\-–]\s*(\d+(?:[.,]\d+)?)\s*%/.exec(text);
      if (abzug) {
        var name = text.slice(0, abzug.index).replace(/^\s*Abz(ü|ue)glich\s*:?\s*/i, '').replace(/[:\s]+$/, '');
        if (!name) name = text.replace(/^\s*Abz(ü|ue)glich\s*:?\s*/i, '');
        ergebnis.zeilen.push({ typ: 'abzug', text: name, prozent: parseFloat(abzug[2].replace(',', '.')) });
        return;
      }
      var zahl = /(\d+(?:[.,]\d+)?)\s*%/.exec(text) || (/(\d+(?:[.,]\d+)?)/.exec(text));
      if (zahl && !ausgangGefunden && text.length <= 60) {
        ausgangGefunden = true;
        ergebnis.ausgang = Math.min(100, parseFloat(zahl[1].replace(',', '.')));
        ergebnis.zeilen.push({ typ: 'ausgang', text: text, prozent: ergebnis.ausgang });
        return;
      }
      ergebnis.zeilen.push({ typ: 'text', text: text });
    });
    return ergebnis;
  }

  function paketIndexieren() {
    var p = zustand.paket;
    var ix = { positionen: new Map(), plaene: new Map(), punkte: new Map(), jeSeite: new Map(), bueroNotizen: new Map() };
    p.Positionen.forEach(function (x) { ix.positionen.set(x.Id, x); });
    p.Plaene.forEach(function (pl) { ix.plaene.set(pl.Id, pl); });
    p.Punkte.forEach(function (pt) {
      ix.punkte.set(pt.Id, pt);
      var k = sKey(pt.PlanId, pt.Seite);
      if (!ix.jeSeite.has(k)) ix.jeSeite.set(k, []);
      ix.jeSeite.get(k).push(pt);
    });
    (p.Notizen || []).forEach(function (n) {
      var k = sKey(n.PlanId, n.Seite);
      if (!ix.bueroNotizen.has(k)) ix.bueroNotizen.set(k, []);
      ix.bueroNotizen.get(k).push(n);
    });
    zustand.index = ix;
    zustand.schema = schemaAuswerten(p.Bewertungsschema);
  }

  // ------------------------------------------------------------------ Werte und Aenderungen
  function norm(v) { return (v === undefined || v === null) ? null : v; }
  function normBem(b) { var s = (b === undefined || b === null) ? '' : String(b).trim(); return s === '' ? null : s; }
  function gleichWert(a, b) { a = norm(a); b = norm(b); return (a === null || b === null) ? a === b : rund(a) === rund(b); }

  function effektiv(pt) {
    var a = zustand.aenderungen.get(pt.Id);
    if (a) return { wert: norm(a.Wert), bemerkung: norm(a.Bemerkung), geaendert: true };
    return { wert: norm(pt.Wert), bemerkung: norm(pt.Bemerkung), geaendert: false };
  }
  /** Werte und Bemerkungen an Punkten plus eigene Notizen - alles, was ins Ergebnis geht. */
  function anzahlAenderungen() { return zustand.aenderungen.size + zustand.notizen.size; }
  function ungesichert() {
    if (!anzahlAenderungen()) return false;
    if (!zustand.ergebnis.zuletzt) return true;
    var neuer = false;
    zustand.aenderungen.forEach(function (a) { if (a.Am > zustand.ergebnis.zuletzt) neuer = true; });
    zustand.notizen.forEach(function (n) { if (n.Am > zustand.ergebnis.zuletzt) neuer = true; });
    return neuer || zustand.ergebnis.geloeschteNotiz === true;
  }

  function aenderungSetzen(pt, wert, bemerkung) {
    var w = wert === null ? null : rund(wert);
    var b = normBem(bemerkung);
    var gleich = gleichWert(w, pt.Wert) && normBem(pt.Bemerkung) === b;
    if (gleich) {
      zustand.aenderungen.delete(pt.Id);
      return dbSchreiben(['aenderungen'], function (t) { t.objectStore('aenderungen').delete(pt.Id); });
    }
    var a = {
      PunktId: pt.Id, WertVorher: norm(pt.Wert), Wert: w,
      BemerkungVorher: norm(pt.Bemerkung), Bemerkung: b, Am: isoJetzt()
    };
    zustand.aenderungen.set(pt.Id, a);
    return dbSchreiben(['aenderungen'], function (t) { t.objectStore('aenderungen').put(a); });
  }
  function aenderungEntfernen(pt) {
    zustand.aenderungen.delete(pt.Id);
    return dbSchreiben(['aenderungen'], function (t) { t.objectStore('aenderungen').delete(pt.Id); });
  }

  // ---- Notizen auf dem Plan (16.12.2026): freier Text an einer Stelle, X/Y = linke obere Ecke als Anteil der Seite
  function neueId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    var s = '';
    for (var i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }
  function notizSpeichern(n) {
    n.Am = isoJetzt();
    zustand.notizen.set(n.Id, n);
    return dbSchreiben(['notizen'], function (t) { t.objectStore('notizen').put(n); });
  }
  async function notizLoeschen(n) {
    zustand.notizen.delete(n.Id);
    // Stand ein Ergebnis mit dieser Notiz schon im OneDrive, ist das Loeschen eine Aenderung, die noch zu speichern ist.
    if (zustand.ergebnis.zuletzt && n.Am <= zustand.ergebnis.zuletzt) {
      zustand.ergebnis.geloeschteNotiz = true;
      try { await dbSchreiben(['meta'], function (t) { t.objectStore('meta').put(zustand.ergebnis, 'ergebnis'); }); } catch (e) { /* nur Anzeige */ }
    }
    return dbSchreiben(['notizen'], function (t) { t.objectStore('notizen').delete(n.Id); });
  }

  // ------------------------------------------------------------------ Paket laden
  async function paketEinlesen(text, optionen) {
    var p;
    try { p = JSON.parse(text); }
    catch (e) { throw new Error('Die Datei ist keine gültige JSON-Datei (' + e.message + ').'); }
    pruefePaket(p);

    if (zustand.paket && !(optionen && optionen.ohneFrage)) {
      var n = anzahlAenderungen();
      if (n > 0) {
        var ungesicherte = ungesichert();
        var ok = await frage('Neues Paket öffnen?',
          'Es liegen ' + n + (n === 1 ? ' Änderung' : ' Änderungen') + ' vor' +
          (ungesicherte ? ', die noch nicht als Ergebnis gespeichert ' + (n === 1 ? 'ist' : 'sind') + '.' : ' (bereits als Ergebnis gespeichert).') +
          ' Beim Öffnen eines anderen Pakets gehen sie verloren.', 'Verwerfen und öffnen');
        if (!ok) return false;
      }
    }

    // Bilder vorab in Blobs wandeln - erst danach die Transaktion starten (sie bliebe sonst nicht offen)
    var blobs = [];
    var kopie = Object.assign({}, p, {
      Plaene: p.Plaene.map(function (pl) {
        return Object.assign({}, pl, {
          Seiten: pl.Seiten.map(function (s) {
            var key = sKey(pl.Id, s.Seite);
            blobs.push([key, dataUrlZuBlob(s.Bild)]);
            var rest = Object.assign({}, s);
            delete rest.Bild;
            rest.BildKey = key;
            return rest;
          })
        });
      })
    });
    p = null;

    try {
      await dbSchreiben(['paket', 'bilder', 'aenderungen', 'meta', 'notizen'], function (t) {
        t.objectStore('paket').clear();
        t.objectStore('bilder').clear();
        t.objectStore('aenderungen').clear();
        t.objectStore('notizen').clear();
        t.objectStore('meta').clear();
        t.objectStore('paket').put(kopie, 'aktuell');
        blobs.forEach(function (b) { t.objectStore('bilder').put(b[1], b[0]); });
        t.objectStore('meta').put({ anzahl: 0, zuletzt: null }, 'ergebnis');
      });
    } catch (e) { throw speicherFehler(e); }

    zustand.paket = kopie;
    zustand.aenderungen = new Map();
    zustand.notizen = new Map();
    zustand.notizModus = null;
    zustand.ergebnis = { anzahl: 0, zuletzt: null };
    zustand.auswahlId = null;
    zustand.entwurf = null;
    paketIndexieren();
    var fremd = kopie.Punkte.filter(function (pt) { return !zustand.index.plaene.has(pt.PlanId); }).length;
    zeige('plaene');
    hinweisZeigen('Paket geöffnet: ' + kopie.Punkte.length + ' Punkte in ' + kopie.Plaene.length + (kopie.Plaene.length === 1 ? ' Plan' : ' Plänen') +
      (fremd ? ' (' + fremd + ' Punkte ohne Plan werden nicht angezeigt)' : '') + '.');
    return true;
  }

  async function paketLaden(text, optionen) {
    try {
      var ok = await paketEinlesen(text, optionen);
      return { ok: ok };
    } catch (e) {
      await fehlerZeigen('Paket lässt sich nicht öffnen', e);
      return { ok: false, fehler: e.message };
    }
  }

  async function dateiGewaehlt() {
    var input = $('dateiwahl');
    var f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    var text;
    try { text = await f.text(); }
    catch (e) { await fehlerZeigen('Datei lässt sich nicht lesen', e); return; }
    await paketLaden(text);
  }

  // ------------------------------------------------------------------ Ergebnis
  function ergebnisBauen() {
    var liste = [];
    zustand.aenderungen.forEach(function (a) {
      var pt = zustand.index.punkte.get(a.PunktId);
      if (pt && gleichWert(a.Wert, pt.Wert) && normBem(a.Bemerkung) === normBem(pt.Bemerkung)) return;
      liste.push({
        PunktId: a.PunktId, WertVorher: norm(a.WertVorher), Wert: a.Wert === null ? null : rund(a.Wert),
        BemerkungVorher: norm(a.BemerkungVorher), Bemerkung: norm(a.Bemerkung), Am: a.Am
      });
    });
    function nachZeit(x, y) { return x.Am < y.Am ? -1 : x.Am > y.Am ? 1 : 0; }
    liste.sort(nachZeit);
    var notizen = Array.from(zustand.notizen.values()).map(function (n) {
      return { Id: n.Id, PlanId: n.PlanId, Seite: n.Seite, X: rund4(n.X), Y: rund4(n.Y), Text: n.Text, Am: n.Am };
    }).sort(nachZeit);
    var erg = {
      Format: FORMAT_ERGEBNIS, Version: notizen.length ? 2 : 1, PaketId: zustand.paket.PaketId,
      Bauvorhaben: { Nummer: zustand.paket.Bauvorhaben.Nummer },
      ErfasstVon: zustand.name, GespeichertAm: isoJetzt(), Aenderungen: liste
    };
    if (notizen.length) erg.Notizen = notizen;
    return erg;
  }
  function ergebnisDateiname(erg) {
    return dateiSicher(zustand.paket.Bauvorhaben.Nummer) + '_Baustelle_' + dateiStempel(zustand.paket.ErstelltAm) +
      '_Ergebnis_' + dateiStempel(erg.GespeichertAm) + '.json';
  }

  async function ergebnisSpeichern() {
    if (!zustand.paket) return;
    if (!anzahlAenderungen() && !zustand.ergebnis.geloeschteNotiz) { await meldung('Keine Änderungen', 'Gegenüber dem Paket wurde nichts geändert und keine Notiz gesetzt. Es gibt nichts zu speichern.'); return; }
    if (!zustand.name) { var n = await namenFragen(true); if (!n) return; }
    var erg = ergebnisBauen();
    var name = ergebnisDateiname(erg);
    var text = JSON.stringify(erg, null, 2);
    var datei = new File([text], name, { type: 'application/json' });
    var weg = '';
    try {
      if (navigator.canShare && navigator.canShare({ files: [datei] })) {
        try {
          await navigator.share({ files: [datei], title: name });
          weg = 'geteilt';
        } catch (e) {
          if (e && e.name === 'AbortError') { hinweisZeigen('Abgebrochen – nichts gespeichert. Die Änderungen bleiben in der App.'); return; }
          weg = '';              // Teilen nicht moeglich: Download versuchen
        }
      }
      if (!weg) {
        var url = URL.createObjectURL(datei);
        var a = h('a', { href: url, download: name });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
        weg = 'geladen';
      }
    } catch (e) { await fehlerZeigen('Ergebnis lässt sich nicht speichern', e); return; }

    zustand.ergebnis = { anzahl: zustand.ergebnis.anzahl + 1, zuletzt: erg.GespeichertAm, geloeschteNotiz: false };
    try { await dbSchreiben(['meta'], function (t) { t.objectStore('meta').put(zustand.ergebnis, 'ergebnis'); }); } catch (e) { /* nur Anzeige */ }
    kopfAktualisieren();
    if (zustand.ansicht === 'aenderungen') aenderungenZeichnen();
    await meldung(weg === 'geteilt' ? 'Ergebnis geteilt' : 'Ergebnis geladen',
      (weg === 'geteilt'
        ? 'Im Teilen-Blatt „In Dateien sichern“ wählen und OneDrive als Ort nehmen. '
        : 'Die Datei „' + name + '“ liegt jetzt im Download-Ordner. ') +
      'Die ' + erg.Aenderungen.length + (erg.Aenderungen.length === 1 ? ' Änderung' : ' Änderungen') +
      (erg.Notizen ? ' und ' + erg.Notizen.length + (erg.Notizen.length === 1 ? ' Notiz' : ' Notizen') : '') +
      ' bleiben in der App erhalten, bis ein neues Paket geöffnet wird.');
  }

  // ------------------------------------------------------------------ Navigation und Zeichnen
  function zeige(name) {
    zustand.ansicht = name;
    ['start', 'plaene', 'aenderungen', 'plan'].forEach(function (a) {
      $('ansicht' + a.charAt(0).toUpperCase() + a.slice(1)).hidden = (a !== name);
    });
    $('navleiste').hidden = !zustand.paket;
    $('btnPlaene').classList.toggle('aktiv', name === 'plaene' || name === 'plan');
    $('btnAenderungen').classList.toggle('aktiv', name === 'aenderungen');
    if (name === 'plaene') planListeZeichnen();
    if (name === 'aenderungen') aenderungenZeichnen();
    kopfAktualisieren();
  }

  function kopfAktualisieren() {
    var p = zustand.paket;
    $('kopfTitel').textContent = p ? p.Bauvorhaben.Nummer + (p.Bauvorhaben.Bezeichnung ? ' – ' + p.Bauvorhaben.Bezeichnung : '') : 'Baustelle';
    var n = anzahlAenderungen();
    $('kopfInfo').textContent = p
      ? 'Paket vom ' + datumZeit(p.ErstelltAm) + ' · ' + n + (n === 1 ? ' Änderung' : ' Änderungen')
      : 'Offline-Bewertung der Grundrisspunkte';
    $('zaehler').textContent = String(n);
  }

  function planListeZeichnen() {
    var liste = $('planListe');
    liste.replaceChildren();
    var p = zustand.paket;
    if (!p) return;
    liste.append(h('div', { class: 'listenkopf', text: 'Plan und Seite wählen' }));
    var gezeigt = 0;
    p.Plaene.forEach(function (pl) {
      pl.Seiten.forEach(function (s) {
        var punkte = zustand.index.jeSeite.get(sKey(pl.Id, s.Seite)) || [];
        var geaendert = punkte.filter(function (pt) { return zustand.aenderungen.has(pt.Id); }).length;
        var notizen = notizenAufSeite(pl.Id, s.Seite).length;
        gezeigt++;
        liste.append(h('button', { class: 'zeile', type: 'button', onclick: function () { planOeffnen(pl.Id, s.Seite); } },
          h('div', { class: 'haupttext' }, h('div', { class: 'titel', text: pl.Name }), h('div', { class: 'klein', text: 'Seite ' + s.Seite })),
          h('div', { class: 'rechts' },
            h('div', null, h('b', { text: punkte.length }), punkte.length === 1 ? ' Punkt' : ' Punkte'),
            h('div', { text: geaendert + ' geändert' + (notizen ? ' · ' + notizen + (notizen === 1 ? ' Notiz' : ' Notizen') : '') }))));
      });
    });
    if (!gezeigt) liste.append(h('p', { class: 'grau', text: 'Das Paket enthält keine Pläne.' }));
  }

  function aenderungenZeichnen() {
    var liste = $('aenderungsListe');
    liste.replaceChildren();
    var e = zustand.ergebnis;
    var n = anzahlAenderungen();
    liste.append(h('div', { class: 'listenkopf', text: n + (n === 1 ? ' Änderung' : ' Änderungen') + ' gegenüber dem Paket · ' +
      (e.anzahl ? 'Ergebnis ' + e.anzahl + '× gespeichert, zuletzt ' + datumZeit(e.zuletzt) : 'Ergebnis noch nicht gespeichert') }));
    if (!n) { liste.append(h('p', { class: 'grau', text: 'Noch keine Änderungen. Punkte im Plan antippen und bewerten, oder mit „Notiz“ einen Text auf den Plan setzen.' })); return; }
    Array.from(zustand.notizen.values()).sort(function (a, b) { return a.Am < b.Am ? 1 : a.Am > b.Am ? -1 : 0; }).forEach(function (no) {
      var plan = zustand.index.plaene.get(no.PlanId);
      liste.append(h('button', { class: 'zeile', type: 'button', onclick: function () { planOeffnen(no.PlanId, no.Seite, null, no.Id); } },
        h('div', { class: 'farbchip notizchip', text: '✎' }),
        h('div', { class: 'haupttext' },
          h('div', { class: 'titel', text: 'Notiz' }),
          h('div', { class: 'klein notiztext', text: no.Text }),
          h('div', { class: 'klein', text: plan ? plan.Name + ', Seite ' + no.Seite : '' })),
        h('div', { class: 'rechts' }, h('div', { class: 'wechsel', text: 'neu' }), h('div', { text: datumZeit(no.Am) }))));
    });
    var alle = Array.from(zustand.aenderungen.values()).sort(function (a, b) { return a.Am < b.Am ? 1 : a.Am > b.Am ? -1 : 0; });
    alle.forEach(function (a) {
      var pt = zustand.index.punkte.get(a.PunktId);
      var pos = pt ? zustand.index.positionen.get(pt.PositionId) : null;
      var plan = pt ? zustand.index.plaene.get(pt.PlanId) : null;
      var chip = h('div', { class: 'farbchip' });
      chip.style.background = (pos && pos.Farbe) || '#1A1919';
      liste.append(h('button', { class: 'zeile', type: 'button', onclick: function () { if (pt) springeZuPunkt(pt.Id); } },
        chip,
        h('div', { class: 'haupttext' },
          h('div', { class: 'titel', text: pos ? pos.PosNr : '(Position unbekannt)' }),
          h('div', { class: 'klein', text: pos ? pos.Kurztext : '' }),
          h('div', { class: 'klein', text: plan && pt ? plan.Name + ', Seite ' + pt.Seite : '' }),
          a.Bemerkung ? h('div', { class: 'klein', text: 'Bemerkung: ' + a.Bemerkung }) : null),
        h('div', { class: 'rechts' }, h('div', { class: 'wechsel' }, formatWert(a.WertVorher) + ' → ' + formatWert(a.Wert)),
          h('div', { text: datumZeit(a.Am) }))));
    });
  }

  async function springeZuPunkt(punktId) {
    var pt = zustand.index.punkte.get(punktId);
    if (!pt) return;
    await planOeffnen(pt.PlanId, pt.Seite, punktId);
  }

  // ------------------------------------------------------------------ Plananzeige
  var flaeche = null;

  function messen() {
    ansicht.vw = flaeche.clientWidth;
    ansicht.vh = flaeche.clientHeight;
    ansicht.fit = Math.min(ansicht.vw / ansicht.B, ansicht.vh / ansicht.H) || 1;
  }
  function begrenzen() {
    var bw = ansicht.B * ansicht.s, bh = ansicht.H * ansicht.s;
    ansicht.tx = bw <= ansicht.vw ? (ansicht.vw - bw) / 2 : Math.min(0, Math.max(ansicht.vw - bw, ansicht.tx));
    ansicht.ty = bh <= ansicht.vh ? (ansicht.vh - bh) / 2 : Math.min(0, Math.max(ansicht.vh - bh, ansicht.ty));
  }
  function anwenden() {
    $('planBild').style.transform = 'translate(' + ansicht.tx + 'px,' + ansicht.ty + 'px) scale(' + ansicht.s + ')';
    markenPositionieren();
  }
  function ganzerPlan() {
    messen();
    ansicht.s = ansicht.fit;
    ansicht.ganz = true;
    ansicht.tx = 0; ansicht.ty = 0;
    begrenzen();
    anwenden();
  }
  function zoomUm(px, py, faktor) {
    var min = ansicht.fit, max = Math.max(ansicht.fit * 16, 3);
    var neu = Math.min(max, Math.max(min, ansicht.s * faktor));
    var f = neu / ansicht.s;
    ansicht.tx = px - (px - ansicht.tx) * f;
    ansicht.ty = py - (py - ansicht.ty) * f;
    ansicht.s = neu;
    ansicht.ganz = Math.abs(neu - ansicht.fit) < 1e-6;
    begrenzen();
    anwenden();
  }
  function punktSichtbar(pt) {
    messen();
    var sx = ansicht.tx + pt.X * ansicht.B * ansicht.s, sy = ansicht.ty + pt.Y * ansicht.H * ansicht.s, m = 56;
    if (sx < m || sx > ansicht.vw - m || sy < m || sy > ansicht.vh - m) {
      ansicht.tx = ansicht.vw / 2 - pt.X * ansicht.B * ansicht.s;
      ansicht.ty = ansicht.vh / 2 - pt.Y * ansicht.H * ansicht.s;
      begrenzen();
      anwenden();
    }
  }

  function bildSetzen(url) {
    return new Promise(function (ok, fehler) {
      var img = $('planBild');
      img.onload = function () { ok(); };
      img.onerror = function () { fehler(new Error('Das Bild der Planseite lässt sich nicht anzeigen.')); };
      img.src = url;
    });
  }

  async function planOeffnen(planId, seiteNr, punktId, notizId) {
    var plan = zustand.index.plaene.get(planId);
    var seite = plan && plan.Seiten.find(function (s) { return s.Seite === seiteNr; });
    if (!seite) return;
    blattSchliessen();
    zeige('plan');
    var token = ++ansicht.laden;
    ansicht.plan = plan; ansicht.seite = seite; ansicht.B = seite.Breite; ansicht.H = seite.Hoehe;
    ansicht.key = sKey(planId, seiteNr);
    $('planName').textContent = plan.Name + ' · Seite ' + seite.Seite;
    var img = $('planBild');
    img.style.width = seite.Breite + 'px';
    img.style.height = seite.Hoehe + 'px';
    img.style.visibility = 'hidden';
    $('planMarken').replaceChildren();
    $('planLinien').replaceChildren();
    ansicht.marken = [];
    ansicht.notizMarken = [];
    notizModusSetzen(null);
    var mm = $('planMeldung');
    mm.textContent = 'Plan wird geladen …';
    mm.hidden = false;
    try {
      var blob = await dbLesen('bilder', seite.BildKey);
      if (token !== ansicht.laden) return;
      if (!blob) throw new Error('Das Bild dieser Seite ist nicht gespeichert. Bitte das Paket erneut öffnen.');
      var alt = ansicht.bildUrl;
      ansicht.bildUrl = URL.createObjectURL(blob);
      await bildSetzen(ansicht.bildUrl);
      if (alt) URL.revokeObjectURL(alt);
      if (token !== ansicht.laden) return;
    } catch (e) {
      if (token !== ansicht.laden) return;
      mm.textContent = e.message || String(e);
      return;
    }
    mm.hidden = true;
    img.style.visibility = 'visible';
    ganzerPlan();
    markenAufbauen();
    markenPositionieren();
    if (punktId) punktWaehlen(punktId);
    if (notizId && zustand.notizen.get(notizId)) { var no = zustand.notizen.get(notizId); punktSichtbar(no); }
  }

  // ---- Marken
  function svgLinie() { return document.createElementNS('http://www.w3.org/2000/svg', 'line'); }

  function markenAufbauen() {
    var linien = $('planLinien'), host = $('planMarken');
    linien.replaceChildren(); host.replaceChildren();
    ansicht.marken = [];
    var punkte = zustand.index.jeSeite.get(ansicht.key) || [];
    var schilder = [], dots = [];
    punkte.forEach(function (pt) {
      var pos = zustand.index.positionen.get(pt.PositionId);
      var farbe = (pos && pos.Farbe) || '#1A1919';
      var frei = typeof pt.SchildX === 'number' && typeof pt.SchildY === 'number';
      var linie = null;
      if (frei) { linie = svgLinie(); linie.setAttribute('stroke', farbe); linien.append(linie); }
      var kreis = h('span', { class: 'kreis' });
      kreis.style.background = farbe;
      var bezeichnung = (pos ? pos.PosNr + ' ' + pos.Kurztext : 'Punkt');
      var dot = h('button', { class: 'punkt', type: 'button', 'aria-label': bezeichnung, onclick: function () { punktWaehlen(pt.Id); } }, kreis);
      var schild = h('button', { class: 'schild', type: 'button', 'aria-label': 'Wert ' + bezeichnung, onclick: function () { punktWaehlen(pt.Id); } });
      schild.style.background = farbe;
      dots.push(dot); schilder.push(schild);
      ansicht.marken.push({ pt: pt, dot: dot, schild: schild, linie: linie, frei: frei });
    });
    schilder.forEach(function (s) { host.append(s); });
    dots.forEach(function (d) { host.append(d); });
    notizenAufbauen();
    markenStil();
  }

  // ---- Notizen auf dem Plan
  function notizenAufSeite(planId, seite) {
    return Array.from(zustand.notizen.values()).filter(function (n) { return n.PlanId === planId && n.Seite === seite; });
  }
  function notizenAufbauen() {
    var host = $('planMarken');
    ansicht.notizMarken.forEach(function (m) { m.el.remove(); });
    ansicht.notizMarken = [];
    if (!ansicht.plan) return;
    var buero = (zustand.index.bueroNotizen.get(ansicht.key) || []);
    buero.forEach(function (n) {
      var el = h('button', { class: 'notiz buero', type: 'button', 'aria-label': 'Hinweis aus dem Büro: ' + (n.Text || ''),
        onclick: function () { notizAnsehen(n); } }, n.Text || '');
      host.append(el);
      ansicht.notizMarken.push({ n: n, el: el });
    });
    notizenAufSeite(ansicht.plan.Id, ansicht.seite.Seite).forEach(function (n) {
      var el = h('button', { class: 'notiz', type: 'button', 'aria-label': 'Notiz: ' + n.Text,
        onclick: function () { notizBearbeiten(n); } }, n.Text);
      host.append(el);
      ansicht.notizMarken.push({ n: n, el: el });
    });
    notizenPositionieren();
  }
  function notizenPositionieren() {
    var f = ansicht.s, B = ansicht.B, H = ansicht.H, tx = ansicht.tx, ty = ansicht.ty;
    ansicht.notizMarken.forEach(function (m) {
      var sx = tx + m.n.X * B * f, sy = ty + m.n.Y * H * f;
      m.el.style.transform = 'translate(' + sx.toFixed(1) + 'px,' + sy.toFixed(1) + 'px)';
    });
  }

  function notizModusSetzen(modus) {
    zustand.notizModus = modus;
    var knopf = $('btnNotiz');
    if (knopf) {
      knopf.classList.toggle('aktiv', !!modus);
      knopf.textContent = modus ? 'Abbrechen' : '+ Notiz';
    }
    var leiste = $('notizLeiste');
    if (leiste) {
      leiste.hidden = !modus;
      leiste.textContent = !modus ? '' : modus.art === 'neu'
        ? 'Stelle für die Notiz antippen (linke obere Ecke des Textes).'
        : 'Neue Stelle für die Notiz antippen.';
    }
    $('planFlaeche').classList.toggle('notizmodus', !!modus);
  }

  /** Ein Tippen auf den Plan im Notizmodus: aus Bildschirm- in Plankoordinaten (0..1). */
  async function notizStelleGetippt(px, py) {
    var modus = zustand.notizModus;
    if (!modus || !ansicht.plan) return;
    var x = (px - ansicht.tx) / (ansicht.s * ansicht.B), y = (py - ansicht.ty) / (ansicht.s * ansicht.H);
    if (x < 0 || x > 1 || y < 0 || y > 1) { hinweisZeigen('Bitte auf den Plan tippen.'); return; }
    notizModusSetzen(null);
    if (modus.art === 'verschieben') {
      var alt = zustand.notizen.get(modus.id);
      if (!alt) return;
      try { await notizSpeichern(Object.assign({}, alt, { X: x, Y: y })); }
      catch (e) { await fehlerZeigen('Notiz lässt sich nicht speichern', speicherFehler(e)); return; }
      notizenAufbauen();
      kopfAktualisieren();
      hinweisZeigen('Notiz verschoben.');
      return;
    }
    var text = await notizTextFragen('Neue Notiz', '');
    if (text === null) return;
    var n = { Id: neueId(), PlanId: ansicht.plan.Id, Seite: ansicht.seite.Seite, X: x, Y: y, Text: text };
    try { await notizSpeichern(n); }
    catch (e) { await fehlerZeigen('Notiz lässt sich nicht speichern', speicherFehler(e)); return; }
    notizenAufbauen();
    kopfAktualisieren();
    hinweisZeigen('Notiz gesetzt. Antippen zum Ändern, Verschieben oder Löschen.');
  }

  /** Fragt den Text; null = abgebrochen. Leerer Text wird nicht angenommen. */
  function notizTextFragen(titel, vorgabe, extra) {
    return modalZeigen(function (dlg, zu) {
      var feld = h('textarea', { class: 'feld', rows: '4', maxlength: '500', 'aria-label': 'Text der Notiz', placeholder: 'Text der Notiz' });
      feld.value = vorgabe || '';
      var fehler = h('div', { class: 'fehlertext', hidden: true, text: 'Bitte einen Text eingeben.' });
      function ok() {
        var t = feld.value.replace(/\s+$/, '').replace(/^\s+/, '');
        if (!t) { fehler.hidden = false; feld.focus(); return; }
        zu(t);
      }
      var knoepfe = h('div', { class: 'knoepfe' });
      (extra || []).forEach(function (x) {
        knoepfe.append(h('button', { class: 'knopf', type: 'button', text: x.text, onclick: function () { zu({ aktion: x.aktion }); } }));
      });
      knoepfe.append(h('button', { class: 'knopf', type: 'button', text: 'Abbrechen', onclick: function () { zu(null); } }),
        h('button', { class: 'knopf haupt', type: 'button', text: 'Speichern', onclick: ok }));
      dlg.append(h('h2', { text: titel }), feld, fehler, knoepfe);
    }, true).then(function (w) { return w === undefined ? null : w; });
  }

  async function notizBearbeiten(n) {
    if (zustand.notizModus) return;
    var w = await notizTextFragen('Notiz', n.Text, [{ text: 'Löschen', aktion: 'loeschen' }, { text: 'Verschieben', aktion: 'verschieben' }]);
    if (w === null) return;
    if (typeof w === 'object' && w.aktion === 'verschieben') { notizModusSetzen({ art: 'verschieben', id: n.Id }); return; }
    if (typeof w === 'object' && w.aktion === 'loeschen') {
      if (!(await frage('Notiz löschen?', '„' + n.Text + '“ wird gelöscht.', 'Löschen'))) return;
      try { await notizLoeschen(n); }
      catch (e) { await fehlerZeigen('Notiz lässt sich nicht löschen', speicherFehler(e)); return; }
      notizenAufbauen();
      kopfAktualisieren();
      hinweisZeigen('Notiz gelöscht.');
      return;
    }
    if (w === n.Text) return;
    try { await notizSpeichern(Object.assign({}, n, { Text: w })); }
    catch (e) { await fehlerZeigen('Notiz lässt sich nicht speichern', speicherFehler(e)); return; }
    notizenAufbauen();
    kopfAktualisieren();
  }

  function notizAnsehen(n) {
    if (zustand.notizModus) return;
    return modalZeigen(function (dlg, zu) {
      dlg.append(h('h2', { text: 'Hinweis aus dem Büro' }), h('p', { class: 'notiztext', text: n.Text || '' }),
        h('p', { class: 'grau', text: (n.Von ? 'Von ' + n.Von + (n.Am ? ', ' + n.Am : '') + '. ' : '') + 'Hinweise aus dem Büro lassen sich hier nur ansehen.' }),
        h('div', { class: 'knoepfe' }, h('button', { class: 'knopf haupt', type: 'button', text: 'OK', onclick: function () { zu(true); } })));
    }, true);
  }

  function markenStil() {
    ansicht.marken.forEach(function (m) {
      var e = effektiv(m.pt);
      var gew = zustand.auswahlId === m.pt.Id;
      m.schild.textContent = formatWert(e.wert);
      m.dot.classList.toggle('geaendert', e.geaendert);
      m.schild.classList.toggle('geaendert', e.geaendert);
      m.dot.classList.toggle('gewaehlt', gew);
      m.schild.classList.toggle('gewaehlt', gew);
      m.dot.style.zIndex = gew ? 4 : 3;
      m.schild.style.zIndex = gew ? 3 : 2;
    });
  }

  function markenPositionieren() {
    notizenPositionieren();
    var f = ansicht.s, B = ansicht.B, H = ansicht.H, tx = ansicht.tx, ty = ansicht.ty;
    ansicht.marken.forEach(function (m) {
      var sx = tx + m.pt.X * B * f, sy = ty + m.pt.Y * H * f;
      m.dot.style.transform = 'translate(' + (sx - 22).toFixed(1) + 'px,' + (sy - 22).toFixed(1) + 'px)';
      if (m.frei) {
        var cx = tx + m.pt.SchildX * B * f, cy = ty + m.pt.SchildY * H * f;
        m.schild.style.transform = 'translate(' + cx.toFixed(1) + 'px,' + cy.toFixed(1) + 'px) translate(-50%,-50%)';
        m.linie.setAttribute('x1', sx.toFixed(1)); m.linie.setAttribute('y1', sy.toFixed(1));
        m.linie.setAttribute('x2', cx.toFixed(1)); m.linie.setAttribute('y2', cy.toFixed(1));
      } else {
        m.schild.style.transform = 'translate(' + (sx + 24).toFixed(1) + 'px,' + sy.toFixed(1) + 'px) translate(0,-50%)';
      }
    });
  }

  // ---- Gesten (Zeiger: ein Finger/Maus = verschieben, zwei Finger = zoomen, Mausrad = zoomen)
  function gestenEinrichten() {
    flaeche = $('planFlaeche');
    var zeiger = new Map();
    var geste = null;

    function rel(e) { var r = flaeche.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    function pinchStart() {
      var a = Array.from(zeiger.values());
      var mx = (a[0].x + a[1].x) / 2, my = (a[0].y + a[1].y) / 2;
      geste = { art: 'pinch', d0: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1, s0: ansicht.s,
        px: (mx - ansicht.tx) / ansicht.s, py: (my - ansicht.ty) / ansicht.s };
    }
    function panStart(art) {
      var a = Array.from(zeiger.values())[0];
      geste = { art: art, x0: a.x, y0: a.y, tx0: ansicht.tx, ty0: ansicht.ty };
    }

    flaeche.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      zeiger.set(e.pointerId, rel(e));
      if (zeiger.size === 1) panStart('warten');
      else if (zeiger.size === 2) {
        pinchStart();
        try { flaeche.setPointerCapture(e.pointerId); } catch (x) { /* egal */ }
      }
    });
    flaeche.addEventListener('pointermove', function (e) {
      if (!zeiger.has(e.pointerId) || !geste) return;
      zeiger.set(e.pointerId, rel(e));
      if (geste.art === 'pinch' && zeiger.size >= 2) {
        var a = Array.from(zeiger.values());
        var mx = (a[0].x + a[1].x) / 2, my = (a[0].y + a[1].y) / 2;
        var d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
        var min = ansicht.fit, max = Math.max(ansicht.fit * 16, 3);
        var s = Math.min(max, Math.max(min, geste.s0 * d / geste.d0));
        ansicht.s = s;
        ansicht.tx = mx - geste.px * s;
        ansicht.ty = my - geste.py * s;
        ansicht.ganz = Math.abs(s - ansicht.fit) < 1e-6;
        begrenzen();
        anwenden();
      } else if (geste.art === 'warten' || geste.art === 'pan') {
        var p = zeiger.get(e.pointerId);
        var dx = p.x - geste.x0, dy = p.y - geste.y0;
        if (geste.art === 'warten') {
          if (Math.hypot(dx, dy) < 6) return;
          geste.art = 'pan';
          try { flaeche.setPointerCapture(e.pointerId); } catch (x) { /* egal */ }
        }
        ansicht.tx = geste.tx0 + dx;
        ansicht.ty = geste.ty0 + dy;
        begrenzen();
        anwenden();
      }
    });
    function ende(e) {
      if (!zeiger.has(e.pointerId)) return;
      // Ein Tippen ohne Verschieben im Notizmodus setzt die Notiz (nicht auf Knoepfen).
      if (e.type === 'pointerup' && zustand.notizModus && geste && geste.art === 'warten' && zeiger.size === 1 &&
          !(e.target && e.target.closest && e.target.closest('button'))) {
        var r = rel(e);
        setTimeout(function () { notizStelleGetippt(r.x, r.y); }, 0);
      }
      zeiger.delete(e.pointerId);
      if (zeiger.size === 0) geste = null;
      else if (zeiger.size === 1) panStart('pan');
    }
    flaeche.addEventListener('pointerup', ende);
    flaeche.addEventListener('pointercancel', ende);
    flaeche.addEventListener('lostpointercapture', ende);
    flaeche.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = rel(e);
      zoomUm(r.x, r.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    document.addEventListener('gesturestart', function (e) { e.preventDefault(); });

    // Groesse aendert sich (Bewertungsblatt auf/zu, Drehen): Mittelpunkt der Ansicht bleibt stehen
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (zustand.ansicht !== 'plan' || !ansicht.plan || !flaeche.clientWidth) return;
        var cx = (ansicht.vw / 2 - ansicht.tx) / ansicht.s, cy = (ansicht.vh / 2 - ansicht.ty) / ansicht.s;
        var warGanz = ansicht.ganz;
        messen();
        if (warGanz) { ansicht.s = ansicht.fit; ansicht.tx = 0; ansicht.ty = 0; }
        else {
          ansicht.s = Math.min(Math.max(ansicht.s, ansicht.fit), Math.max(ansicht.fit * 16, 3));
          ansicht.tx = ansicht.vw / 2 - cx * ansicht.s;
          ansicht.ty = ansicht.vh / 2 - cy * ansicht.s;
        }
        begrenzen();
        anwenden();
        if (ansicht.sichtbarFuer) { punktSichtbar(ansicht.sichtbarFuer); ansicht.sichtbarFuer = null; }
      }).observe(flaeche);
    }
  }

  // ------------------------------------------------------------------ Bewerten
  function punktWaehlen(punktId) {
    if (zustand.notizModus) return;
    var pt = zustand.index.punkte.get(punktId);
    if (!pt) return;
    zustand.auswahlId = punktId;
    var e = effektiv(pt);
    zustand.entwurf = { wert: e.wert, bemerkung: e.bemerkung || '', abzuege: new Set(), vorAbzug: e.wert };
    blattAufbauen(pt);
    $('blatt').hidden = false;
    $('blatt').scrollTop = 0;
    markenStil();
    ansicht.sichtbarFuer = pt;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (ansicht.sichtbarFuer) { punktSichtbar(ansicht.sichtbarFuer); ansicht.sichtbarFuer = null; }
      });
    });
  }

  function blattSchliessen() {
    zustand.auswahlId = null;
    zustand.entwurf = null;
    bl = null;
    var b = $('blatt');
    b.hidden = true;
    b.replaceChildren();
    markenStil();
  }

  function parsePct(text) {
    var s = String(text).replace(/[%\s]/g, '');
    if (s === '') return { ok: true, wert: null };
    if (!/^\d+([.,]\d+)?$/.test(s)) return { ok: false };
    var v = parseFloat(s.replace(',', '.'));
    if (v > 100) return { ok: false };
    return { ok: true, wert: rund(v / 100) };
  }

  function abzugWert() {
    var e = zustand.entwurf, sum = 0;
    e.abzuege.forEach(function (i) { sum += zustand.schema.zeilen[i].prozent; });
    return rund(Math.max(0, zustand.schema.ausgang - sum) / 100);
  }

  function setWert(w) {
    var e = zustand.entwurf;
    e.abzuege.clear();
    e.wert = w;
    bl.ungueltig = false;
    blattAktualisieren();
  }

  function abzugUmschalten(i) {
    var e = zustand.entwurf;
    if (e.abzuege.has(i)) {
      e.abzuege.delete(i);
      e.wert = e.abzuege.size === 0 ? e.vorAbzug : abzugWert();
    } else {
      if (e.abzuege.size === 0) e.vorAbzug = e.wert;
      e.abzuege.add(i);
      e.wert = abzugWert();
    }
    bl.ungueltig = false;
    blattAktualisieren();
  }

  function blattAktualisieren(quelle) {
    var e = zustand.entwurf;
    bl.jetzt.textContent = formatWert(e.wert);
    if (quelle !== 'eingabe') {
      bl.eingabe.value = e.wert === null ? '' : pctText(e.wert);
      bl.eingabe.classList.remove('ungueltig');
      bl.fehler.hidden = true;
    }
    bl.schema.forEach(function (z) {
      var an = z.typ === 'abzug' ? e.abzuege.has(z.index)
        : (e.abzuege.size === 0 && e.wert !== null && gleichWert(e.wert, zustand.schema.ausgang / 100));
      z.el.classList.toggle('gewaehlt', an);
      z.haken.textContent = an ? '✓' : '';
    });
  }

  function naechsterPunkt(pt) {
    var liste = (zustand.index.jeSeite.get(sKey(pt.PlanId, pt.Seite)) || []).slice();
    liste.sort(function (a, b) {
      var pa = zustand.index.positionen.get(a.PositionId), pb = zustand.index.positionen.get(b.PositionId);
      var c = String(pa ? pa.PosNr : '').localeCompare(String(pb ? pb.PosNr : ''), 'de', { numeric: true });
      return c || (a.Y - b.Y) || (a.X - b.X);
    });
    var i = liste.findIndex(function (x) { return x.Id === pt.Id; });
    return liste.length > 1 ? liste[(i + 1) % liste.length] : null;
  }

  async function uebernehmen(weiter) {
    var pt = zustand.index.punkte.get(zustand.auswahlId);
    if (!pt || !zustand.entwurf) return;
    if (bl.ungueltig) {
      bl.fehler.hidden = false;
      bl.eingabe.focus();
      return;
    }
    var e = zustand.entwurf;
    var nxt = weiter ? naechsterPunkt(pt) : null;
    try {
      await aenderungSetzen(pt, e.wert, e.bemerkung);
    } catch (x) { await fehlerZeigen('Änderung lässt sich nicht speichern', speicherFehler(x)); return; }
    kopfAktualisieren();
    if (nxt) {
      punktWaehlen(nxt.Id);
      if (nxt.Id === pt.Id) hinweisZeigen('Nur ein Punkt auf dieser Seite.');
    } else {
      blattSchliessen();
      if (weiter) hinweisZeigen('Nur ein Punkt auf dieser Seite.');
    }
    markenStil();
  }

  async function zuruecksetzen() {
    var pt = zustand.index.punkte.get(zustand.auswahlId);
    if (!pt) return;
    try { await aenderungEntfernen(pt); }
    catch (x) { await fehlerZeigen('Änderung lässt sich nicht zurücksetzen', speicherFehler(x)); return; }
    kopfAktualisieren();
    blattSchliessen();
    hinweisZeigen('Auf den Wert aus dem Paket zurückgesetzt.');
  }

  function blattAufbauen(pt) {
    var b = $('blatt');
    b.replaceChildren();
    bl = { schema: [], ungueltig: false };
    var pos = zustand.index.positionen.get(pt.PositionId);
    var plan = zustand.index.plaene.get(pt.PlanId);
    var e = zustand.entwurf;
    var gruppe = pos && pos.Gruppe ? (pos.Gruppe.Kuerzel ? pos.Gruppe.Kuerzel + ' – ' : '') + (pos.Gruppe.Name || '') : 'keine Gruppe';

    var chip = h('div', { class: 'farbchip' });
    chip.style.background = (pos && pos.Farbe) || '#1A1919';
    b.append(h('div', { class: 'blatt-kopf' }, chip,
      h('div', null,
        h('div', { class: 'posnr', text: pos ? pos.PosNr : '(Position unbekannt)' }),
        h('div', { class: 'kurz', text: pos ? pos.Kurztext : '' }),
        h('div', { class: 'meta', text: 'Gruppe: ' + gruppe + ' · Plan: ' + (plan ? plan.Name : '?') + ', Seite ' + pt.Seite }))));

    bl.jetzt = h('div', { class: 'zahl' });
    b.append(h('div', { class: 'werte' },
      h('div', null, h('div', { class: 'name', text: 'Im Paket' }), h('div', { class: 'zahl', text: formatWert(norm(pt.Wert)) })),
      h('div', { class: 'jetzt' }, h('div', { class: 'name', text: 'Jetzt' }), bl.jetzt)));

    var sz = zustand.schema.zeilen;
    if (sz.length) {
      b.append(h('div', { class: 'abschnitt', text: 'Bewertungsschema' }));
      var host = h('div', { class: 'schema' });
      sz.forEach(function (z, i) {
        if (z.typ === 'text') { host.append(h('div', { class: 'schematext', text: z.text })); return; }
        var haken = h('span', { class: 'haken' });
        var zeile;
        if (z.typ === 'ausgang') {
          zeile = h('button', { class: 'schemazeile ausgang', type: 'button', onclick: function () { setWert(rund(zustand.schema.ausgang / 100)); } },
            haken, h('span', { class: 'text', text: z.text }), h('span', { class: 'betrag', text: 'Start' }));
        } else {
          zeile = h('button', { class: 'schemazeile', type: 'button', onclick: function () { abzugUmschalten(i); } },
            haken, h('span', { class: 'text', text: z.text }), h('span', { class: 'betrag', text: '−' + String(z.prozent).replace('.', ',') + ' %' }));
        }
        host.append(zeile);
        bl.schema.push({ typ: z.typ, index: i, el: zeile, haken: haken });
      });
      b.append(host);
    }

    b.append(h('div', { class: 'abschnitt', text: 'Wert direkt eingeben' }));
    bl.eingabe = h('input', { class: 'feld', type: 'text', inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Wert in Prozent', placeholder: 'leer' });
    bl.fehler = h('div', { class: 'fehlertext', hidden: true, text: 'Bitte eine Zahl von 0 bis 100 eingeben (Komma oder Punkt).' });
    bl.eingabe.addEventListener('input', function () {
      var r = parsePct(bl.eingabe.value);
      if (!r.ok) { bl.ungueltig = true; bl.eingabe.classList.add('ungueltig'); return; }
      bl.ungueltig = false;
      bl.eingabe.classList.remove('ungueltig');
      bl.fehler.hidden = true;
      e.abzuege.clear();
      e.wert = r.wert;
      blattAktualisieren('eingabe');
    });
    bl.eingabe.addEventListener('blur', function () {
      if (!bl.ungueltig) bl.eingabe.value = e.wert === null ? '' : pctText(e.wert);
    });
    bl.eingabe.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { bl.eingabe.blur(); uebernehmen(false); } });
    function schritt(d) {
      var p = Math.round((e.wert === null ? 0 : e.wert) * 1000) / 10;
      p = Math.min(100, Math.max(0, p + d));
      setWert(rund(p / 100));
    }
    b.append(h('div', { class: 'eingabezeile' },
      h('div', { class: 'prozentfeld' }, bl.eingabe, h('span', { class: 'einheit', text: '%' })),
      h('button', { class: 'knopf', type: 'button', text: '−1', 'aria-label': 'Einen Prozentpunkt weniger', onclick: function () { schritt(-1); } }),
      h('button', { class: 'knopf', type: 'button', text: '+1', 'aria-label': 'Einen Prozentpunkt mehr', onclick: function () { schritt(1); } }),
      h('button', { class: 'knopf', type: 'button', text: '100', onclick: function () { setWert(1); } }),
      h('button', { class: 'knopf', type: 'button', text: '0', onclick: function () { setWert(0); } }),
      h('button', { class: 'knopf', type: 'button', text: 'leer', 'aria-label': 'Noch nicht bewertet', onclick: function () { setWert(null); } })));
    b.append(bl.fehler);

    b.append(h('div', { class: 'abschnitt', text: 'Bemerkung' }));
    var bem = h('textarea', { class: 'feld', rows: '2', 'aria-label': 'Bemerkung', placeholder: 'Bemerkung (optional)' });
    bem.value = e.bemerkung;
    bem.addEventListener('input', function () { e.bemerkung = bem.value; });
    b.append(bem);

    var hatAenderung = zustand.aenderungen.has(pt.Id);
    var weiterZiel = naechsterPunkt(pt);
    b.append(h('div', { class: 'knoepfe fest' },
      h('button', { class: 'knopf haupt', type: 'button', text: 'Übernehmen', onclick: function () { uebernehmen(false); } }),
      h('button', { class: 'knopf haupt', type: 'button', text: 'Übernehmen & nächster Punkt', disabled: weiterZiel ? null : true, onclick: function () { uebernehmen(true); } }),
      h('button', { class: 'knopf', type: 'button', text: 'Zurücksetzen', disabled: hatAenderung ? null : true, onclick: zuruecksetzen }),
      h('button', { class: 'knopf', type: 'button', text: 'Abbrechen', onclick: blattSchliessen })));

    blattAktualisieren();
  }

  // ------------------------------------------------------------------ Menue
  function oeffneDateiwahl() { $('dateiwahl').click(); }

  function menueZeigen() {
    modalZeigen(function (dlg, zu) {
      var e = zustand.ergebnis;
      function eintrag(text, fn, haupt) {
        return h('button', { class: 'knopf' + (haupt ? ' haupt' : ''), type: 'button', text: text, onclick: function () { zu(); fn(); } });
      }
      var m = h('div', { class: 'menue' },
        eintrag('Paket öffnen', oeffneDateiwahl, true),
        zustand.paket ? eintrag('Pläne', function () { zeige('plaene'); }) : null,
        zustand.paket ? eintrag('Änderungen (' + anzahlAenderungen() + ')', function () { zeige('aenderungen'); }) : null,
        zustand.paket ? eintrag('Ergebnis speichern', ergebnisSpeichern) : null,
        eintrag('Name ändern: ' + (zustand.name || '(noch keiner)'), function () { namenFragen(false); }));
      dlg.append(h('h2', { text: 'Menü' }), m,
        h('div', { class: 'fuss', text: (zustand.paket ? 'Letztes Ergebnis: ' + (e.anzahl ? e.anzahl + '× gespeichert, zuletzt ' + datumZeit(e.zuletzt) : 'noch nicht gespeichert') + '. ' : '') + 'Baustelle, Fassung ' + APP_VERSION + '.' }),
        h('div', { class: 'knoepfe' }, h('button', { class: 'knopf', type: 'button', text: 'Schließen', onclick: function () { zu(); } })));
    }, true);
  }

  // ------------------------------------------------------------------ Start
  async function zustandLaden() {
    var p = await dbLesen('paket', 'aktuell');
    if (!p) return;
    try {
      zustand.paket = p;
      paketIndexieren();
      (await dbAlle('aenderungen')).forEach(function (a) { zustand.aenderungen.set(a.PunktId, a); });
      (await dbAlle('notizen')).forEach(function (n) { zustand.notizen.set(n.Id, n); });
      var er = await dbLesen('meta', 'ergebnis');
      if (er) zustand.ergebnis = er;
    } catch (e) {
      zustand.paket = null; zustand.index = null; zustand.aenderungen = new Map(); zustand.notizen = new Map();
      throw e;
    }
  }

  function ereignisseVerdrahten() {
    $('btnMenue').addEventListener('click', menueZeigen);
    $('btnStartOeffnen').addEventListener('click', oeffneDateiwahl);
    $('dateiwahl').addEventListener('change', dateiGewaehlt);
    $('btnPlaene').addEventListener('click', function () { zeige('plaene'); });
    $('btnAenderungen').addEventListener('click', function () { zeige('aenderungen'); });
    $('btnSpeichern').addEventListener('click', ergebnisSpeichern);
    $('btnGanz').addEventListener('click', ganzerPlan);
    $('btnNotiz').addEventListener('click', function () {
      if (zustand.notizModus) { notizModusSetzen(null); return; }
      blattSchliessen();
      notizModusSetzen({ art: 'neu' });
    });
    window.addEventListener('error', function (ev) { hinweisZeigen('Fehler: ' + (ev.message || 'unbekannt'), 'fehler'); });
    window.addEventListener('unhandledrejection', function (ev) {
      var r = ev.reason;
      hinweisZeigen('Fehler: ' + ((r && r.message) || r || 'unbekannt'), 'fehler');
    });
  }

  async function starten() {
    try { zustand.name = localStorage.getItem(NAME_KEY) || ''; } catch (e) { zustand.name = ''; }
    gestenEinrichten();
    ereignisseVerdrahten();
    try {
      db = await dbOeffnen();
      await zustandLaden();
    } catch (e) {
      zeige('start');
      await fehlerZeigen('Lokaler Speicher', e);
    }
    zeige(zustand.paket ? 'plaene' : 'start');
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      var hatteSteuerung = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register('sw.js').catch(function (e) { if (window.console) console.warn('Service Worker:', e); });
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (hatteSteuerung) hinweisZeigen('Neue Fassung geladen – sie gilt nach dem nächsten Start der App.');
        hatteSteuerung = true;
      });
    }
    if (!zustand.name) await namenFragen(true);
  }

  // Fuer Pruefung und Fehlersuche
  window.paketLaden = function (text, optionen) { return paketLaden(text, optionen); };
  window.ergebnisErzeugen = function () { return zustand.paket ? ergebnisBauen() : null; };
  window.baustelle = { zustand: zustand, schemaAuswerten: schemaAuswerten, version: APP_VERSION };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', starten);
  else starten();

})();
