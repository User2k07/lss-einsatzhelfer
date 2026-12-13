// ==UserScript==
// @name         LSS Einsatzhelfer – per Klick alarmieren (Beta)
// @namespace    local.lss.einsatzhelfer
// @version      0.7.0
// @author       User2k07
// @homepageURL  https://github.com/User2k07/lss-einsatzhelfer
// @supportURL   https://github.com/User2k07/lss-einsatzhelfer/issues
// @updateURL    https://raw.githubusercontent.com/User2k07/lss-einsatzhelfer/main/LSS-Einsatzhelfer.user.js
// @downloadURL  https://raw.githubusercontent.com/User2k07/lss-einsatzhelfer/main/LSS-Einsatzhelfer.user.js
// @description  Liest Einsatzanforderungen, wählt verfügbare Fahrzeuge und alarmiert per Klick oder Tastenkürzel. Nicht unterstützte Sonderanforderungen werden als „manuell“ ausgewiesen (Teilalarmierung).
// @match        https://www.leitstellenspiel.de/*
// @match        https://polizei.leitstellenspiel.de/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
    'use strict';
    const MIN_CHANCE = 50;
    const SCRIPT_VERSION = '0.7.0';
    const SETTINGS_KEY = 'lss-einsatzhelfer.settings.v1';
    const DEFAULT_SETTINGS = { beginner: true, queued: true, minChance: MIN_CHANCE, partial: true, autoCheck: true, hotkeys: true, missingText: true, listButtons: true, eventHint: true, speechHelper: true, speechAutoNext: true };
    // Einsatzkatalog ändert sich selten: gekürzt im localStorage; unbekannter Einsatztyp lädt sofort neu.
    const MISSION_CACHE_KEY = 'lss-einsatzhelfer.mission-types.v2';
    const MISSION_CACHE_TTL = 6 * 60 * 60 * 1000;
    // Fahrzeugbestand zwischenspeichern; der Status kommt ohnehin aus der Einsatzliste (fms-Attribut).
    // Ab 45 s Alter wird im Hintergrund erneuert, ohne die Alarmierung warten zu lassen.
    const VEHICLE_CACHE_KEY = 'lss-einsatzhelfer.vehicles.v2';
    const VEHICLE_DIRTY_KEY = 'lss-einsatzhelfer.vehicles.dirty.v1';
    const VEHICLE_CACHE_TTL = 5 * 60 * 1000;
    const VEHICLE_REFRESH_AFTER = 45 * 1000;
    const VEHICLE_FIELDS = ['id', 'vehicle_type', 'fms_real', 'queued_mission_id', 'target_type', 'target_id',
        'building_id', 'tractive_vehicle_id', 'tractive_random'];
    const FIRE_STATION_CACHE_KEY = 'lss-einsatzhelfer.fire-stations.v1';
    const FIRE_STATION_CACHE_TTL = 60 * 60 * 1000;

    function readTimedCache(storage, key, ttl, now = Date.now()) {
        try {
            const entry = JSON.parse(storage.getItem(key) || 'null');
            if (!entry || !Number.isFinite(entry.savedAt) || now < entry.savedAt || now - entry.savedAt >= ttl || entry.data === undefined) return null;
            return entry;
        } catch { return null; }
    }

    function writeTimedCache(storage, key, data, now = Date.now()) {
        try { storage.setItem(key, JSON.stringify({ savedAt: now, data })); return true; }
        catch { return false; } // Volles/gesperrtes Storage darf die Alarmierung nicht verhindern.
    }

    function readMissionCache(storage, now = Date.now()) {
        const entry = readTimedCache(storage, MISSION_CACHE_KEY, MISSION_CACHE_TTL, now);
        return entry && Array.isArray(entry.data) ? entry.data : null;
    }

    function trimMissions(list) {
        return list.map(m => ({ id: m?.id, name: m?.name, requirements: m?.requirements, chances: m?.chances, additional: m?.additional }));
    }

    function trimVehicles(list) {
        // Object.hasOwn bleibt erhalten: fehlendes queued_mission_id ≠ null.
        return list.map(v => Object.fromEntries(VEHICLE_FIELDS.filter(k => Object.hasOwn(v, k)).map(k => [k, v[k]])));
    }

    function waitForDOM(check, trigger, timeout, root, Observer = MutationObserver) {
        return new Promise((resolve, reject) => {
            let observer;
            let timer;
            let done = false;
            const finish = (error, value) => {
                if (done) return;
                done = true;
                observer?.disconnect();
                clearTimeout(timer);
                if (error) reject(error); else resolve(value);
            };
            const inspect = () => {
                if (done) return;
                try { if (check()) finish(null, true); }
                catch (error) { finish(error); }
            };
            inspect();
            if (done) return;
            try {
                observer = new Observer(inspect);
                observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'fms'] });
                timer = setTimeout(() => { inspect(); if (!done) finish(null, false); }, timeout);
                trigger();
                inspect();
            } catch (error) { finish(error); }
        });
    }

    // Wartet auf eine Spiel-Nachladung. Statt stur bis zum Timeout zu warten, endet das Warten,
    // sobald die ausgelöste Anfrage fertig ist – auch wenn sie nichts Neues gebracht hat.
    // `jq` ist ein Aktivitätszähler mit `active` (laufende Anfragen) und optional `started` (bisher gestartete).
    // Ohne Zähler: Verhalten wie bisher (bis Treffer oder Timeout).
    function waitForAjax(check, trigger, timeout, jq = globalThis.jQuery, interval = 30) {
        return new Promise((resolve, reject) => {
            const tracks = !!jq && typeof jq.active === 'number';
            const startedBefore = tracks ? jq.started : undefined;
            const start = Date.now();
            let sawRequest = false;
            let idleSince = null;
            let done = false;
            let timer;
            const finish = (error, value) => {
                if (done) return;
                done = true;
                clearInterval(timer);
                if (error) reject(error); else resolve(value);
            };
            const tick = () => {
                if (done) return;
                try {
                    if (check()) return finish(null, true);
                    const now = Date.now();
                    if (now - start >= timeout) return finish(null, false);
                    if (!tracks) return;
                    if (jq.active > 0) { sawRequest = true; idleSince = null; return; }
                    // Sehr schnelle Anfrage zwischen zwei Prüfungen: am Startzähler erkennen.
                    if (!sawRequest && typeof jq.started === 'number' && jq.started !== startedBefore) { sawRequest = true; idleSince = now; }
                    idleSince ??= now;
                    // Anfrage fertig (kurze Nachfrist fürs Rendern) bzw. gar keine Anfrage ausgelöst.
                    if (now - idleSince >= (sawRequest ? 100 : 400)) finish(null, false);
                } catch (error) { finish(error); }
            };
            timer = setInterval(tick, interval);
            try { trigger(); } catch (error) { finish(error); return; }
            tick();
        });
    }

    function normalizeSettings(value) {
        const s = value && typeof value === 'object' ? value : {};
        const bool = (v, fallback) => typeof v === 'boolean' ? v : fallback;
        return {
            beginner: bool(s.beginner, true),
            queued: bool(s.queued, true),
            minChance: Number.isInteger(s.minChance) && s.minChance >= 0 && s.minChance <= 100 ? s.minChance : MIN_CHANCE,
            partial: bool(s.partial, true),
            autoCheck: bool(s.autoCheck, true),
            hotkeys: bool(s.hotkeys, true),
            missingText: bool(s.missingText, true),
            listButtons: bool(s.listButtons, true),
            eventHint: bool(s.eventHint, true),
            speechHelper: bool(s.speechHelper, true),
            speechAutoNext: bool(s.speechAutoNext, true),
        };
    }

    function readSettings(storage) {
        const raw = storage.getItem(SETTINGS_KEY);
        try { return normalizeSettings(raw ? JSON.parse(raw) : null); }
        catch { return { ...DEFAULT_SETTINGS }; }
    }

    function writeSettings(storage, value) {
        const settings = normalizeSettings(value);
        storage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        return settings;
    }

    function resolvePatientCount(rowsCount, reportedCount, mayHavePatients) {
        const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 500;
        if (!valid(rowsCount)) throw Error('Patientenliste konnte nicht zuverlässig gelesen werden.');
        if (reportedCount != null && !valid(reportedCount)) throw Error('Die aktuelle Patientenzahl ist ungültig. Bitte Einsatz neu laden.');
        if (rowsCount > 0) {
            if (reportedCount != null && rowsCount !== reportedCount) throw Error('Patientenliste und aktuelle Einsatzdaten unterscheiden sich. Bitte Einsatz neu laden und erneut prüfen.');
            return rowsCount;
        }
        if (reportedCount != null) return reportedCount;
        if (!mayHavePatients) return 0;
        return null; // Unbekannt: separater RTW-Rückfall, keine erfundene Patientenzahl.
    }
    // Dokumentierte Feuerwehr-Anfängerschwellen (einschließlich Kleinwachen).
    const FIRE_THRESHOLDS = {
        platform_trucks: 3, heavy_rescue_vehicles: 4, mobile_air_vehicles: 5,
        battalion_chief_vehicles: 6, gwoil: 6, water_tankers: 7, gwmess: 10,
        hazmat_vehicles: 11, height_rescue_units: 12, mobile_command_vehicles: 13,
        hazmat_dekon: 14, fwk: 14,
    };

    function accountProgress(buildings, isOwnMission) {
        if (!Array.isArray(buildings) || buildings.some(b => b.building_type == null || !Number.isInteger(Number(b.building_type)))) {
            throw Error('Gebäudedaten nicht lesbar; Anfängerregeln können nicht sicher berechnet werden.');
        }
        const fireStations = buildings.filter(b => [0, 18].includes(Number(b.building_type))).length;
        return { fireStations, isOwnMission: isOwnMission === true };
    }

    function belowThreshold(key, progress) {
        return progress?.isOwnMission === true && Number.isInteger(progress.fireStations) &&
            progress.fireStations >= 0 && FIRE_THRESHOLDS[key] != null && progress.fireStations < FIRE_THRESHOLDS[key];
    }

    function includeChance(chances, key, minimum = MIN_CHANCE) {
        const raw = chances?.[key];
        if (raw == null) return true; // Ohne Wahrscheinlichkeit: fester Bedarf.
        if (raw === '' || typeof raw === 'boolean') throw Error(`Ungültige Wahrscheinlichkeit: ${key}`);
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 100) throw Error(`Ungültige Wahrscheinlichkeit: ${key}`);
        return value > 0 && value >= minimum;
    }

    function checkboxId(box) {
        if (/^\d+$/.test(String(box.value))) return String(box.value);
        return box.id?.match(/^vehicle_checkbox_(\d+)$/)?.[1] || '';
    }

    function vehicleState(box, data) {
        // Die Einsatzliste ist aktueller als der möglicherweise gecachte API-Bestand.
        const raw = box.getAttribute('fms');
        if (raw != null && raw !== '') return /^\d+$/.test(raw) ? Number(raw) : NaN;
        return data.state;
    }

    function dispatchMode(box, data, options = {}) {
        if (box.disabled || !box.isConnected) return null;
        const state = vehicleState(box, data);
        // Bereits bekannte Folgeaufträge nicht ersetzen; auch nicht am aktuellen Einsatz abziehen.
        if (data.queuedMissionId) return null;
        if (options.missionId && data.targetType === 'mission' && data.targetId === options.missionId) return null;
        if ([1, 2].includes(state)) return 'immediate';
        // Status allein genügt nicht: Das Spiel muss eine aktive Checkbox im Weiteralarmieren-Tab anbieten.
        if (options.allowQueued && data.queueKnown === true && [3, 4].includes(state) &&
            box.closest?.('#occupied, #vehicle_show_table_occupied, #vehicle_show_table_body_occupied')) return 'queued';
        return null;
    }

    function scanVehicles(boxes, own, options = {}) {
        const loaded = new Map();
        const available = new Map();
        const stats = { boxes: boxes.length, unmatched: 0, disabled: 0, otherState: 0, unknownState: 0 };
        for (const box of boxes) {
            const id = checkboxId(box);
            const data = own.get(id);
            if (!data) { stats.unmatched++; continue; }
            loaded.set(id, data);
            if (box.disabled || !box.isConnected) { stats.disabled++; continue; }
            const state = vehicleState(box, data);
            if (!Number.isInteger(state)) { stats.unknownState++; continue; }
            const mode = dispatchMode(box, data, options);
            if (!mode) { stats.otherState++; continue; }
            if (!available.has(id) || (available.get(id).mode === 'queued' && mode === 'immediate')) available.set(id, { ...data, state, box, mode });
        }
        return { available: [...available.values()].sort((a, b) => Number(a.mode === 'queued') - Number(b.mode === 'queued')), loaded: [...loaded.values()], stats };
    }

    // Nur selbstfahrende Fahrzeuge; keine Anhänger/AB ohne Zugfahrzeugprüfung.
    const LF = [0, 1, 6, 7, 8, 9, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 30, 37, 87, 88, 89, 90];
    const RW = [4, 30, 90];
    const TYPES = {
        electric_car_firetrucks: ['Löschfahrzeuge (LF/TLF/HLF)', [...LF, 107, 121]],
        field_fire_lf: ['Löschfahrzeug (separat vom TLF)', [0, 1, 6, 7, 8, 9, 30, 37, 88, 89, 90]],
        brush_truck: ['TLF-W', [187, 188, 189]],
        wildfire_equipment: ['GW-Waldbrand', [190]],
        area_fire_tlf: ['TLF mit mindestens 3.000 l', [18, 23, 24, 25, 87, 121]],
        firetrucks: ['Löschfahrzeuge', LF],
        drone: ['Drohneneinheiten', [126, 127, 128, 129]],
        water_damage_pump: ['Feuerlöschpumpen', [...LF, 107, 163, 166, 187, 188, 189, 190]],
        platform_trucks: ['Drehleitern', [2]],
        heavy_rescue_vehicles: ['Rüstwagen / HLF', RW],
        battalion_chief_vehicles: ['ELW 1', [3]],
        mobile_command_vehicles: ['ELW 2', [34]],
        mobile_air_vehicles: ['GW-A', [5]],
        gwoil: ['GW-Öl', [10]],
        gwmess: ['GW-Messtechnik', [12]],
        water_tankers: ['Schlauchwagen', [11, 13, 14, 15, 16]],
        hazmat_vehicles: ['GW-Gefahrgut', [27]],
        hazmat_dekon: ['Dekon-P', [53]],
        height_rescue_units: ['GW-Höhenrettung', [33]],
        fwk: ['Feuerwehrkran', [57]],
        police_cars: ['Funkstreifenwagen', [32]],
        police_motorcycle: ['Polizeimotorräder', [95]],
        civil_patrolcar: ['Zivilstreifenwagen', [98]],
        police_helicopters: ['Polizeihubschrauber', [61]],
        police_service_group_leader: ['Dienstgruppenleitung', [103]],
        k9: ['Diensthundeführer', [94]],
        grukw: ['GruKw', [50]],
        lebefkw: ['leBefKw', [35]],
        fukw: ['FüKW Polizei', [51]],
        gefkw: ['Gefangenenkraftwagen', [52]],
        wasserwerfer: ['Wasserwerfer', [72]],
        ambulances: ['RTW', [28]],
        patient_transport_ktw: ['KTW', [38]],
        nef: ['NEF', [29]],
        helicopter: ['Rettungshubschrauber', [31]],
        lna: ['LNA', [55]],
        orgl: ['OrgL', [56]],
        gw_san: ['GW-San', [60]],
        seg_elw: ['ELW SEG', [59]],
        thw_gkw: ['GKW', [39]],
        thw_mtwtz: ['MTW-TZ', [40]],
        thw_mzkw: ['MzGW FGr N', [41]],
        thw_lkw: ['LKW K 9', [42]],
        gw_werkfeuerwehr: ['GW-Werkfeuerwehr', [83]],
        ulf: ['ULF', [84]],
        teleskopmast: ['TM 50', [85]],
        turboloescher: ['Turbolöscher', [86]],
        arff: ['FLF', [75]],
        rettungstreppe: ['Rettungstreppe', [76]],
        rescue_dog_units: ['Rettungshundefahrzeuge', [91]],
        // Tierrettungs-Einsätze (1013–1036). Laut Einsatzhilfe zählt nur der GW-Tierrettung (Typ 185);
        // der Anh Tierrettung (186) bleibt wie alle Anhänger außen vor.
        animal_rescue: ['GW-Tierrettung', [185]],
        ventilation: ['GW-Lüfter', [114]],
        // Netzersatzanlagen: Anhänger/AB, werden mit passendem freiem Zugfahrzeug alarmiert (siehe TOWING).
        // NEA 200 zählt laut Spiel auch als NEA 50; reine NEA 50 werden bevorzugt (Reihenfolge).
        energy_supply: ['NEA 50', [110, 111, 175, 179, 112, 113]],
        energy_supply_2: ['NEA 200', [112, 113, 180]],
        oneof_fire_engine_or_rescue: ['LF oder RW', [...LF, 4]],
        oneof_tree_fire_mtw_rescue: ['LF, MTW oder RW', [...LF, 36, 4]],
        small_oil_firetruck: ['Löschfahrzeug (oder HLF)', LF],
        small_oil_rescue: ['Rüstwagen (oder dasselbe HLF)', RW],
        flooded_basement_firetruck: ['Löschfahrzeug (oder HLF)', LF],
        flooded_basement_rescue: ['Rüstwagen (oder dasselbe HLF)', RW],
        lf_rw_firetruck: ['Löschfahrzeug (oder HLF)', LF],
        lf_rw_rescue: ['Rüstwagen (oder dasselbe HLF)', RW],
        truck_patient_transport: ['RTW, NAW oder RTH', [28, 74, 31]],
        truck_patient_doctor: ['NEF oder derselbe NAW/RTH', [29, 74, 31]],
        highway_police: ['FuStW (AP) – Autobahnpolizei', [184]],
        railway_fire: ['Bahnrettung (RW-Schiene / HLF Schiene)', [162, 163]],
        railway_separate_lf: ['Löschfahrzeuge zusätzlich zur Bahnrettung', LF],
        supermarket_lf: ['Löschfahrzeug ohne TLF', [0, 1, 6, 7, 8, 9, 30, 37, 88, 89, 90, 107]],
        oneof_small_animal_fire_mtw: ['LF, HLF oder MTW', [...LF, 36]],
        oneof_fire_engine_or_rescue_or_oil_equipment: ['LF, RW oder GW-Öl', [...LF, 4, 10]],
        oneof_police_patrol_or_motorcycle: ['FuStW oder Motorrad', [32, 95]],
        oneof_police_patrol_or_civil_patrol: ['FuStW oder Zivilstreife', [32, 98]],
        oneof_police_patrol_or_civil_patrol_or_motorcycle: ['FuStW, Zivilstreife oder Motorrad', [32, 98, 95]],
    };
    // Anhänger und Abrollbehälter (laut LSSM-Fahrzeugliste). Sie zählen, wenn sie schon unterwegs oder vor Ort
    // sind, werden vom Helfer aber nicht selbst alarmiert (keine Zugfahrzeugprüfung).
    const TRAILERS = [43, 44, 47, 48, 49, 54, 62, 66, 67, 68, 70, 71, 77, 78, 92, 96, 101, 102, 108, 110, 111, 112, 113, 115, 116,
        117, 119, 132, 136, 141, 142, 143, 146, 155, 164, 168, 169, 170, 174, 175, 178, 179, 180, 183, 186, 191, 192];
    // Anhänger, die der Helfer mit Zugfahrzeug alarmieren darf → mögliche Zugfahrzeug-Typen (laut LSSM-Fahrzeugliste).
    // Im Einsatzfenster gelten vorrangig die Angaben des Spiels an der Checkbox (tractive_vehicle_id/possible_tractive).
    const NEA_FW_TRACTIVE = [90, 4, 27, 53, 104, 105, 6, 8, 9, 15, 16, 18, 21, 22];
    const TOWING = {
        110: [41], // NEA 50 (THW) – MzGW (FGr N)
        111: NEA_FW_TRACTIVE, // NEA 50 (Feuerwehr)
        112: [122], // NEA 200 (THW) – LKW 7 Lbw (FGr E)
        113: NEA_FW_TRACTIVE, // NEA 200 (Feuerwehr)
        175: [172], // Anh NEA 50 (SEG) – LKW Technik (Notstrom)
        179: [46], // AB-NEA 50 – WLF
        180: [46], // AB-NEA 200 – WLF
    };
    const isTowable = type => Object.hasOwn(TOWING, type);

    const boxAttr = (v, name) => v.box?.getAttribute?.(name) ?? null;
    function vehicleFms(v) {
        const raw = boxAttr(v, 'fms');
        return raw != null && raw !== '' ? Number(raw) : v.state;
    }
    function vehicleBuilding(v) {
        const raw = boxAttr(v, 'building_id') ?? v.buildingId;
        return raw == null || raw === '' ? null : String(raw);
    }

    // Zugfahrzeug wie das Spiel bestimmen (missionAlarmTrailerCheck): festes Zugfahrzeug, sonst „zufällig“ = erstes freies
    // Fahrzeug (Status 2) der möglichen Typen in Typ-Reihenfolge, auf derselben Wache (oder überall, falls erlaubt).
    // So hakt der Helfer dasselbe Zugfahrzeug an, das das Spiel für den Anhänger reserviert.
    function findTractor(trailer, available, reserved) {
        if (!isTowable(trailer.type) || trailer.mode !== 'immediate' || vehicleFms(trailer) !== 2) return null;
        const free = v => v.id !== trailer.id && !TRAILERS.includes(v.type) && v.mode === 'immediate' && vehicleFms(v) === 2 &&
            !reserved.has(v.id) && [null, '', '0'].includes(boxAttr(v, 'trailer_vehicle_id'));
        const randomAttr = boxAttr(trailer, 'tractive_random');
        const fixedRaw = boxAttr(trailer, 'tractive_vehicle_id') ?? trailer.tractiveId;
        const fixedId = fixedRaw == null || ['', '0'].includes(String(fixedRaw)) ? null : String(fixedRaw);
        const random = randomAttr != null ? randomAttr === '1' : (trailer.tractiveRandom != null ? Boolean(Number(trailer.tractiveRandom)) : !fixedId);
        if (!random) return fixedId ? available.find(v => v.id === fixedId && free(v)) || null : null;
        let possible = TOWING[trailer.type];
        try {
            const parsed = JSON.parse(boxAttr(trailer, 'possible_tractive') || 'null');
            if (Array.isArray(parsed) && parsed.length) possible = parsed.map(Number).filter(Number.isInteger);
        } catch { /* Liste aus LSSM */ }
        const building = vehicleBuilding(trailer);
        const anyBuilding = boxAttr(trailer, 'tractive_building_random') === '1';
        for (const type of possible) {
            const ofType = available.filter(v => v.type === type && free(v));
            const same = building != null && ofType.find(v => vehicleBuilding(v) === building);
            if (same) return same;
            if (anyBuilding && ofType.length) return ofType[0];
        }
        return null;
    }

    function vehicleName(v) {
        const text = v.box?.closest?.('tr')?.querySelector?.('a[href^="/vehicles/"]')?.textContent?.trim();
        return text || `Fzg. ${v.id}`;
    }

    // Anzeigenamen der roten Meldung „Fehlende Fahrzeuge“ → Fahrzeugtypen, die das Spiel dafür zählt.
    // Übernommen aus LSSM (extendedCallWindow/i18n/de_DE.json, enhancedMissingVehicles.vehiclesByRequirement).
    const LF_TYPES = [0, 1, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 30, 37, 6, 7, 8, 87, 88, 89, 9, 90, 107, 119, 121, 163, 166, 167, 187, 188, 189];
    const MISSING_LABELS = [
        [['Anhänger Drucklufterzeugung'], [44]],
        [['Außenlastbehälter', 'Außenlastbehälter (allgemein)'], [96]],
        [['Betreuungs- und Verpflegungsausstattung', 'Betreuungs- und Verpflegungsausstattungen'], [130, 132, 139, 141, 178]],
        [['Boot', 'Boote'], [66, 67, 68, 70, 71]],
        [['Bt-Kombi', 'Bt-Kombis'], [131]],
        [['DHuFüKW'], [94]],
        [['Dekon-P'], [53, 54]],
        [['Drehleiter (DLK 23)', 'Drehleitern (DLK 23)'], [2, 85]],
        [['ELW 1 (SEG)'], [59]],
        [['ELW 1'], [3, 34, 78, 128, 129]],
        [['ELW 2'], [34, 78, 129]],
        [['Fahrzeug des THW (MzKW oder GKW)'], [39, 41]],
        [['Feuerlöschpumpe (z. B. LF)', 'Feuerlöschpumpen (z. B. LF)'], [0, 1, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 30, 37, 6, 7, 8, 87, 88, 89, 9, 90, 101, 102, 107, 119, 121, 163, 187, 188, 189]],
        [['Flugfeldlöschfahrzeug', 'Flugfeldlöschfahrzeuge'], [75]],
        [['FuStW'], [32, 103]],
        [['Funkstreifenwagen oder Polizeimotorrad', 'Funkstreifenwagen oder Polizeimotorräder'], [32, 95, 103]],
        [['Funkstreifenwagen oder Zivilstreifenwagen oder Polizeimotorrad', 'Funkstreifenwagen oder Zivilstreifenwagen oder Polizeimotorräder'], [32, 95, 98, 103]],
        [['Funkstreifenwagen oder Zivilstreifenwagen'], [32, 98, 103]],
        [['Funkstreifenwagen (Dienstgruppenleitung)'], [103]],
        [['FwK'], [57, 182]],
        [['FüKW (Polizei)'], [51]],
        [['GW-Atemschutz'], [5, 48]],
        [['GW-Gefahrgut'], [27, 77]],
        [['GW-Höhenrettung'], [33, 155, 158]],
        [['GW-Messtechnik'], [12]],
        [['GW-San'], [60]],
        [['GW-Taucher'], [63, 69]],
        [['GW-Werkfeuerwehr'], [83]],
        [['GW-Öl'], [10, 49]],
        [['GefKw'], [52]],
        [['Gerätekraftwagen (GKW)'], [39]],
        [['GruKw'], [50]],
        [['LKW Kipper (LKW K 9)'], [42]],
        [['Löschfahrzeug (LF)', 'Löschfahrzeuge (LF)'], LF_TYPES],
        [['Löschfahrzeug, Rüstwagen oder Gerätewagen Öl'], [...LF_TYPES, 4, 162, 47, 10, 49]],
        [['Löschfahrzeug oder Rüstwagen'], [...LF_TYPES, 162, 4, 47]],
        [['MEK-Fahrzeug', 'MEK-Fahrzeuge'], [81, 82]],
        [['Polizeihubschrauber'], [61, 156]],
        [['Polizeimotorrad', 'Polizeimotorräder'], [95]],
        [['Polizeipferd', 'Polizeipferde'], [134, 135, 136]],
        [['RTW oder KTW oder KTW-B'], [28, 38, 58, 74, 97]],
        [['RTW'], [28, 74, 97]],
        [['Radlader (BRmG R)'], [43]],
        [['Rettungshundestaffel', 'Rettungshundestaffeln'], [91, 92]],
        [['Rettungstreppe', 'Rettungstreppen'], [76]],
        [['Rüstwagen oder HLF'], [4, 30, 39, 47, 90, 162, 163]],
        [['SEK-Fahrzeug', 'SEK-Fahrzeuge'], [79, 80]],
        [['Schlauchwagen (GW-L2 Wasser, SW 1000, SW 2000 oder Ähnliches)', 'Schlauchwagen (GW-L2 Wasser oder SW)'], [11, 13, 14, 15, 16, 62, 101, 102, 143, 190, 191, 192]],
        [['Schmutzwasserpumpe', 'Schmutzwasserpumpen'], [101, 102]],
        [['THW-Einsatzleitung (MTW-TZ)'], [40]],
        [['MzGW (FGr N)'], [41]],
        [['Teleskopmast', 'Teleskopmasten'], [85]],
        [['Turbolöscher'], [86]],
        [['ULF mit Löscharm'], [84]],
        [['Wasserwerfer'], [72]],
        [['Zivilstreifenwagen'], [98]],
        [['leBefKw'], [35]],
        [['NEA50'], [110, 111, 112, 113, 175, 179]],
        [['NEA200'], [112, 113, 180]],
        [['MzGW SB'], [109]],
        [['FüKW (THW)'], [144]],
        [['FüKomKW'], [145]],
        [['Anh FüLa'], [146]],
        [['FmKW'], [147]],
        [['MTW FGr K'], [148]],
        [['Lüfter'], [114, 115, 116]],
        [['Drohneneinheit', 'Drohneneinheiten'], [125, 126, 127, 128, 129]],
        [['ATV'], [152]],
        [['ELW Bergrettung'], [151]],
        [['GW-Bergrettung'], [149, 150]],
        [['Höhenrettung (Bergrettung)'], [155, 158]],
        [['Hubschrauber mit Winde'], [156, 157]],
        [['Bergrettungsfahrzeug'], [149, 150, 151, 152, 158]],
        [['Schneefahrzeug', 'Schneefahrzeuge'], [154]],
        [['Seenotrettungsboot', 'Seenotrettungsboote'], [160]],
        [['Seenotrettungskreuzer'], [159]],
        [['Hubschrauber (Seenotrettung)'], [161]],
        [['Seenotrettungsboot oder Seenotrettungskreuzer', 'Seenotrettungsboote oder Seenotrettungskreuzer'], [159, 160]],
        [['Bahnrettungsfahrzeug', 'Bahnrettungsfahrzeuge'], [162, 163, 164]],
        [['LauKw'], [165]],
        [['MTW-TeSi'], [173]],
        [['GW-TeSi'], [171]],
        [['Anh TeSi'], [174]],
        [['MzGW (FGr BrB)'], [181]],
        [['Mobilkran', 'Mobilkräne'], [57, 182]],
        [['Anh Plattform (FGr BrB)'], [183]],
        [['FuStW (AP)'], [184]],
        [['GW-Tierrettung'], [185, 186]],
        [['GW-Waldbrand'], [190, 191, 192]],
        [['TLF-W'], [187, 188, 189]],
    ];

    const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Saisonale Event-Gegenstände (Ostereier, Weihnachtsmann, Kürbisse …) zum Einsammeln. Das Spiel ändert deren
    // Aufbau je Event; erkannt wird deshalb an technischen Merkmalen (Bilddatei, ID, Klasse, Link) – nie an
    // Texten, die Spieler selbst vergeben (Fahrzeug-/AAO-Namen, Chat), um Fehlalarme zu vermeiden.
    // Darstellung je Event: Symbol, Name des Gegenstands, Eventname, Farben (Hintergrund, Rahmen, Schrift).
    const EVENT_KINDS = {
        christmas: { emoji: '🎅', item: 'Weihnachtsmann', event: 'Weihnachts-Event', colors: ['#fdecea', '#c9302c', '#7a1010'] },
        easter: { emoji: '🥚', item: 'Osterei', event: 'Oster-Event', colors: ['#eaf7e4', '#5cb85c', '#2b542c'] },
        halloween: { emoji: '🎃', item: 'Kürbis', event: 'Halloween-Event', colors: ['#fff1e0', '#e67e22', '#5a2e00'] },
        valentine: { emoji: '💝', item: 'Herz', event: 'Valentins-Event', colors: ['#fde8f1', '#d63384', '#6f1240'] },
        generic: { emoji: '🎁', item: 'Event-Gegenstand', event: 'Event', colors: ['#fcf0d9', '#f0ad4e', '#7a4a00'] },
    };

    // Eindeutige Merkmale zuerst. „easter/egg“ ist schwach: Das Spiel hat Einsammel-Gegenstände zu Ostern eingeführt
    // und nutzt die Bezeichnung seither auch für andere Events (z. B. den Weihnachtsmann) weiter.
    const EVENT_PATTERNS = [
        [/christmas|xmas|weihnacht|santa|nikolaus|advent|snowman|schneemann|reindeer|rentier|lebkuchen|gingerbread|wichtel/i, 'christmas'],
        [/halloween|pumpkin|k(?:ue|ü)rbis|gespenst|(?:^|[^a-z])ghost/i, 'halloween'],
        [/valentin/i, 'valentine'],
        [/easter|oster(?:ei|n\b|[-_])|(?:^|[^a-z])eggs?(?:[^a-z]|$)/i, 'easter'],
        [/collectible|collect[-_]|sammel|event[-_]?(?:item|object|reward|collect)|seasonal[-_]?item|geschenk|gift[-_]?box/i, 'generic'],
    ];
    const WEAK_EVENT_KINDS = new Set(['easter', 'generic']);

    function classifyEventSignature(signature) {
        for (const [pattern, kind] of EVENT_PATTERNS) if (pattern.test(signature)) return kind;
        return null;
    }

    // Abzeichen/Auszeichnungen (z. B. Event-Abzeichen neben dem Einsatztitel) sind KEINE Gegenstände zum Einsammeln.
    const BADGE_PATTERN = /badge|award|abzeichen|achievement|medal|medaille|trophy|troph(?:ä|ae)e|pokal|orden|rosette/i;
    const isBadgeSignature = signature => BADGE_PATTERN.test(signature);

    // „Kein Gegenstand – ausblenden“: Merkmale ohne wechselnde Zahlen (Einsatz-/Fahrzeugnummern), damit dieselbe
    // Art Element in allen Einsätzen ausgeblendet bleibt.
    const EVENT_IGNORE_KEY = 'lss-einsatzhelfer.event-ignore.v1';
    const eventFingerprint = signature => String(signature).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);

    function readEventIgnore(storage) {
        try {
            const list = JSON.parse(storage?.getItem(EVENT_IGNORE_KEY) ?? '[]');
            return new Set(Array.isArray(list) ? list.filter(item => typeof item === 'string' && item) : []);
        } catch { return new Set(); }
    }

    function addEventIgnore(storage, signatures) {
        const set = readEventIgnore(storage);
        for (const signature of signatures) set.add(eventFingerprint(signature));
        storage.setItem(EVENT_IGNORE_KEY, JSON.stringify([...set].slice(-100)));
        return set;
    }

    // Ostersonntag (gregorianisch, Meeus/Jones/Butcher).
    function easterSunday(year) {
        const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
        const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
        const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
        const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
        return new Date(year, month - 1, day);
    }

    // Welches Event ist nach Kalender gerade wahrscheinlich? (Zeiträume großzügig um die Feiertage.)
    function seasonEventKind(date = new Date()) {
        const m = date.getMonth() + 1, d = date.getDate();
        if ((m === 11 && d >= 15) || m === 12 || (m === 1 && d <= 10)) return 'christmas';
        if ((m === 10 && d >= 10) || (m === 11 && d <= 7)) return 'halloween';
        if (m === 2 && d >= 5 && d <= 18) return 'valentine';
        const easter = easterSunday(date.getFullYear());
        const days = (new Date(date.getFullYear(), date.getMonth(), d) - easter) / 86400000;
        if (days >= -28 && days <= 21) return 'easter';
        return null;
    }

    // Aus allen Merkmalen eines Gegenstands (eigene + enthaltene Bilder) die Event-Art bestimmen.
    function resolveEventKind(signatures, date = new Date()) {
        const kinds = signatures.map(classifyEventSignature).filter(Boolean);
        if (!kinds.length) return null;
        const strong = kinds.find(kind => !WEAK_EVENT_KINDS.has(kind));
        if (strong) return strong;
        // Nur „Osterei“-/Allgemein-Bezeichnung: Kalender entscheidet (Weihnachtsmann im Dezember).
        const season = seasonEventKind(date);
        if (season) return season;
        return kinds.includes('easter') ? 'easter' : 'generic';
    }

    const eventKindInfo = kind => EVENT_KINDS[kind] ?? EVENT_KINDS.generic;

    // Zerlegt den Fahrzeugteil der roten Meldung, z. B. „2 Löschfahrzeuge (LF), 1 ELW 1“, in bekannte Posten.
    // Formen „2 Name“, „2x Name“ und „Name: 2“. Unbekannte Reste werden zurückgegeben (→ „manuell“).
    function parseMissingVehicles(text) {
        let remaining = ` ${String(text ?? '').replace(/\s+/g, ' ').trim()} `;
        const byLabel = new Map();
        const variants = MISSING_LABELS.flatMap(([texts, types]) => texts.map(variant => [variant, texts[0], types]))
            .sort((a, b) => b[0].length - a[0].length); // Längste zuerst: „ELW 1 (SEG)“ vor „ELW 1“.
        for (const [variant, label, types] of variants) {
            const name = escapeRegex(variant);
            const re = new RegExp(`(^|[\\s,])(?:(\\d+)x?\\s+${name}|${name}:\\s*(\\d+))(?=\\s*(?:[,.]|$))`, 'i');
            for (let match = remaining.match(re); match; match = remaining.match(re)) {
                const count = Number(match[2] ?? match[3]);
                if (Number.isSafeInteger(count) && count > 0 && count <= 500) {
                    const item = byLabel.get(label) ?? { label, count: 0, types };
                    item.count += count;
                    byLabel.set(label, item);
                }
                remaining = `${remaining.slice(0, match.index)}${match[1]},${remaining.slice(match.index + match[0].length)}`;
            }
        }
        const rest = remaining.split(',').map(part => part.replace(/^[\s.]+|[\s.]+$/g, '')).filter(Boolean);
        return { items: [...byLabel.values()], rest };
    }

    // ---- Eigene AAO je Einsatzart ----
    // Gespeichert wird NUR, was der Spieler ändert: { [Einsatzkennung]: { name, counts: { [TYPES-Schlüssel]: Anzahl } } }.
    // Nicht eingetragene Fahrzeugarten bleiben automatisch; 0 heißt „nicht schicken“. Ohne Eintrag: Verhalten wie bisher.
    const AAO_KEY = 'lss-einsatzhelfer.aao.v1';

    function normalizeAaoEntry(entry) {
        if (!entry || typeof entry !== 'object') return null;
        const counts = {};
        for (const [key, value] of Object.entries(entry.counts ?? {})) {
            const n = Number(value);
            if (!Object.hasOwn(TYPES, key) || key.startsWith('missing:') || !Number.isInteger(n) || n < 0 || n > 99) continue;
            counts[key] = n;
        }
        if (!Object.keys(counts).length) return null;
        return { name: String(entry.name ?? '').slice(0, 200), counts };
    }

    function readCustomAao(storage) {
        try {
            const raw = JSON.parse(storage?.getItem(AAO_KEY) ?? '{}');
            const result = {};
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                for (const [key, entry] of Object.entries(raw)) {
                    const normalized = normalizeAaoEntry(entry);
                    if (normalized) result[key] = normalized;
                }
            }
            return result;
        } catch { return {}; }
    }

    function writeCustomAao(storage, key, entry) {
        const all = readCustomAao(storage);
        const normalized = normalizeAaoEntry(entry);
        if (normalized) all[key] = normalized; else delete all[key];
        storage.setItem(AAO_KEY, JSON.stringify(all));
        return normalized;
    }

    // Wendet die eigene AAO auf den automatisch berechneten Bedarf an und beschreibt die Änderungen.
    function applyCustomAao(needed, entry) {
        const changes = [];
        for (const [key, n] of Object.entries(entry?.counts ?? {})) {
            if (!Object.hasOwn(TYPES, key)) continue;
            const before = needed[key] ?? 0;
            if (n === 0) delete needed[key]; else needed[key] = n;
            if (before !== n) changes.push(n === 0 ? `${TYPES[key][0]} entfällt` : `${n} × ${TYPES[key][0]}${before ? ` (statt ${before})` : ' (zusätzlich)'}`);
        }
        return changes;
    }

    const nonempty = value => value != null && value !== false && value !== '' && value !== 0 &&
        (typeof value !== 'object' || Object.keys(value).length > 0);

    function missionKey(href, origin) {
        const url = new URL(href, origin);
        const match = url.pathname.match(/^\/einsaetze\/(\d+)(?:-(\d+))?(?:\/([a-z0-9_-]+))?\/?$/i);
        if (url.origin !== origin || !match) throw Error('Einsatztyp im Hilfe-Link nicht eindeutig erkannt.');
        // Keine stillschweigende Rückstufung einer unbekannten Variante zum Basiseinsatz.
        for (const key of url.searchParams.keys()) {
            if (!['missionID', 'mission_id', 'iframe', 'overlay_index', 'additive_overlays'].includes(key)) {
                throw Error(`Einsatzvariante mit Parameter „${key}“ noch nicht unterstützt.`);
            }
        }
        let overlay = match[2] ?? '';
        let additive = match[3] ?? '';
        for (const key of ['overlay_index', 'additive_overlays']) {
            if (url.searchParams.getAll(key).length > 1) throw Error(`Mehrdeutiger Variantenparameter: ${key}`);
        }
        const queryOverlay = url.searchParams.get('overlay_index');
        if (queryOverlay != null && queryOverlay !== '') {
            if (!/^\d+$/.test(queryOverlay)) throw Error('Ungültiger overlay_index im Hilfe-Link.');
            const normalized = queryOverlay.replace(/^0+(?=\d)/, '');
            if (overlay && overlay !== normalized) throw Error('Widersprüchlicher overlay_index im Hilfe-Link.');
            overlay = normalized; // 0 ist eine gültige Variante, kein fehlender Wert.
        }
        const queryAdditive = url.searchParams.get('additive_overlays');
        if (queryAdditive != null && queryAdditive !== '') {
            if (!/^[a-z]+$/.test(queryAdditive)) throw Error('Ungültige additive_overlays im Hilfe-Link.');
            if (additive && additive !== queryAdditive) throw Error('Widersprüchliche additive_overlays im Hilfe-Link.');
            additive = queryAdditive;
        }
        return match[1] + (overlay !== '' ? `-${overlay}` : '') + (additive ? `/${additive}` : '');
    }

    const describeValue = value => {
        const text = value != null && typeof value === 'object' ? JSON.stringify(value) : String(value);
        return text.length > 60 ? `${text.slice(0, 57)}…` : text;
    };

    // Liefert den unterstützten Bedarf UND die Liste der nicht abgedeckten Anforderungen.
    // requirements() unten bricht wie bisher bei jeder nicht abgedeckten Anforderung ab.
    function requirementsDetailed(mission, progress = null, minimum = MIN_CHANCE, actualPatients = undefined) {
        if (!mission || !mission.requirements || typeof mission.requirements !== 'object') {
            throw Error('Keine verlässlichen Anforderungen für diesen Einsatz vorhanden.');
        }
        const needed = {};
        const unsupported = [];
        const missionRequirements = { ...mission.requirements };
        delete missionRequirements.ambulances;
        // Einsatz 676 enthält in der Einsatzliste zusätzlich eine doppelte LF-Anforderung.
        // Für diesen Sonderfall gilt laut gewünschter Regel: genau ein LF ODER RW.
        const missionName = String(mission.name || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('de-DE');
        if (String(mission.id) === '1001' || missionName === 'ölspur auf autobahn') {
            return { needed: { highway_police: 2, firetrucks: 2 }, unsupported: [] };
        }
        if (/^(379|380|381)(\/a)?$/.test(String(mission.id)) || ['pkw im gleisbett', 'pwk im gleisbett'].includes(missionName)) {
            return { needed: { railway_fire: 1, battalion_chief_vehicles: 1, police_cars: 1, railway_separate_lf: 3 }, unsupported: [] };
        }
        if (['700', '700-0'].includes(String(mission.id)) || /^bewusstlose person am lkw[ -]steuer$/.test(missionName)) {
            return { needed: { police_cars: 1, lf_rw_firetruck: 1, lf_rw_rescue: 1, truck_patient_transport: 1, truck_patient_doctor: 1 }, unsupported: [] };
        }
        const hunterRule = String(mission.id) === '415' || missionName === 'jäger verletzt passant durch schuss';
        if (hunterRule) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        if (['117', '119'].includes(String(mission.id)) || ['kürbisse geklaut', 'süßigkeitendiebstahl', 'süssigkeitendiebstahl'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_civil_patrol = 1;
        }
        const supermarketRule = ['26', '26/a', '34'].includes(String(mission.id)) || ['brand im supermarkt', 'brand in supermarkt'].includes(missionName);
        const machineRule = String(mission.id) === '459' || ['brennende baumaschine', 'brennende baumachine'].includes(missionName);
        const branchesRule = ['159', '160'].includes(String(mission.id)) || ['äste auf fahrbahn', 'äste auf der fahrbahn', 'umherfliegendes baumaterial'].includes(missionName);
        const toxicAnimalRule = String(mission.id) === '947' || (missionName === 'giftiges kleintier entflohen' && !missionRequirements.animal_rescue);
        const dirtyRoadRule = String(mission.id) === '436' || ['verschmutzte fahrbahn', 'verschmutze fahrbahn'].includes(missionName);
        const forcedChances = new Set();
        const replacedChances = new Set();
        if (supermarketRule) {
            for (const key of ['firetrucks', 'heavy_rescue_vehicles', 'mobile_command_vehicles', 'gwmess']) {
                delete missionRequirements[key];
                replacedChances.add(key);
            }
            missionRequirements.supermarket_lf = 3;
            missionRequirements.platform_trucks = 1;
            missionRequirements.battalion_chief_vehicles = 1;
            forcedChances.add('platform_trucks');
            forcedChances.add('battalion_chief_vehicles');
        }
        if (machineRule || toxicAnimalRule || dirtyRoadRule) {
            for (const key of ['firetrucks', 'heavy_rescue_vehicles', 'oneof_fire_engine_or_rescue']) {
                delete missionRequirements[key];
                replacedChances.add(key);
            }
            missionRequirements.lf_rw_firetruck = 1;
            missionRequirements.lf_rw_rescue = 1;
            delete missionRequirements.police_cars;
            if (toxicAnimalRule) {
                missionRequirements.police_cars = 1;
                forcedChances.add('police_cars');
            } else missionRequirements.oneof_police_patrol_or_motorcycle = machineRule ? 2 : 1;
            if (machineRule) {
                delete missionRequirements.water_needed;
                missionRequirements.battalion_chief_vehicles = 1;
                forcedChances.add('battalion_chief_vehicles');
            }
        }
        if (branchesRule) missionRequirements.firetrucks = 1;
        if (String(mission.id) === '608' || missionName === 'abgebrochener notruf') {
            delete missionRequirements.oneof_police_patrol_or_motorcycle;
            missionRequirements.police_cars = 1;
        }
        if (['189', '241'].includes(String(mission.id)) || ['verkehrsbehinderung', 'wildunfall'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        const garageRule = String(mission.id) === '158' || missionName === 'tiefgarage unter wasser';
        const lfRwRule = garageRule || ['31', '277'].includes(String(mission.id)) || ['person im aufzug', 'auslaufende betriebsstoffe'].includes(missionName);
        if (lfRwRule) {
            delete missionRequirements.oneof_fire_engine_or_rescue;
            delete missionRequirements.firetrucks;
            delete missionRequirements.heavy_rescue_vehicles;
            if (garageRule) delete missionRequirements.water_damage_pump;
            missionRequirements.lf_rw_firetruck = 1;
            missionRequirements.lf_rw_rescue = 1;
        }
        const smallAnimalRule = String(mission.id) === '78' || (missionName === 'kleintier in not' && !missionRequirements.animal_rescue);
        if (smallAnimalRule) {
            delete missionRequirements.platform_trucks;
            delete missionRequirements.firetrucks;
            missionRequirements.oneof_small_animal_fire_mtw = 1;
        }
        if (['64', '82'].includes(String(mission.id)) || ['metalldiebstahl', 'einbruch in wohnung'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_civil_patrol = 1;
        }
        if (['148', '149', '448'].includes(String(mission.id)) || ['ampelausfall', 'pannenfahrzeug', 'ermittlung nach unfallflucht', 'ermittlungen nach unfallflucht'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        const floodedBasementRule = String(mission.id) === '91' || missionName === 'keller unter wasser';
        if (floodedBasementRule) {
            delete missionRequirements.water_damage_pump;
            delete missionRequirements.oneof_fire_engine_or_rescue;
            delete missionRequirements.firetrucks;
            delete missionRequirements.heavy_rescue_vehicles;
            missionRequirements.flooded_basement_firetruck = 1;
            missionRequirements.flooded_basement_rescue = 1;
        }
        if (['301', '506', '510', '668'].includes(String(mission.id)) || ['tiere auf der fahrbahn', 'hundeangriff', 'zwangseinweisung', 'ampelausfall (regelung erforderlich)'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 2;
        }
        // Die gleichnamige Feuerwehrvariante 27 behält ihre eigenen Anforderungen.
        if (String(mission.id) === '128' || (missionName === 'auffahrunfall' && missionRequirements.oneof_police_patrol_or_motorcycle)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        if (String(mission.id) === '948' || missionName === 'schwerer erntediebstahl') {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_civil_patrol = 2;
        }
        if (String(mission.id) === '625' || missionName === 'person steckt mit hand in kanaldeckel') {
            delete missionRequirements.firetrucks;
            delete missionRequirements.police_cars;
            missionRequirements.oneof_fire_engine_or_rescue = 1;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        if (['614', '615', '615/a', '616'].includes(String(mission.id)) || missionName === 'unbefugtes betreten einer gleisanlage') {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_motorcycle = 2;
        }
        if (['190', '209', '494', '566', '567'].includes(String(mission.id)) || ['diebstahl aus kfz', 'fahrraddiebstahl', 'beschädigte radarfalle', 'drogenhandel aufgeflogen', 'diebstahl auf baustelle'].includes(missionName)) {
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_civil_patrol_or_motorcycle = 1;
        }
        if (String(mission.id) === '94' || missionName === 'kleine ölspur') {
            delete missionRequirements.oneof_fire_engine_or_rescue_or_oil_equipment;
            delete missionRequirements.firetrucks;
            delete missionRequirements.heavy_rescue_vehicles;
            missionRequirements.small_oil_firetruck = 1;
            missionRequirements.small_oil_rescue = 1;
        }
        const treeRule = String(mission.id) === '12' || missionName === 'baum auf straße';
        if (treeRule) {
            delete missionRequirements.firetrucks;
            delete missionRequirements.heavy_rescue_vehicles;
            missionRequirements.oneof_tree_fire_mtw_rescue = 1;
        }
        // Benutzerregel: ausschließlich ein regulärer KTW, auch bei unbekannter Patientenzahl.
        if (String(mission.id) === '147' || missionName === 'krankentransport') return { needed: { patient_transport_ktw: 1 }, unsupported: [] };
        const mushroomRescue = String(mission.id) === '949' || missionName === 'pilzsucher im wald verunglückt';
        if (['2-0', '259-0', '337-0'].includes(String(mission.id)) || missionName === 'brennender pkw (e-auto)') {
            // Benutzerregel: zwei Löschfahrzeuge beliebiger unterstützter LF/TLF/HLF-Bauart.
            delete missionRequirements.firetrucks;
            missionRequirements.electric_car_firetrucks = 2;
        }
        if (['66', '85', '951'].includes(String(mission.id)) || ['notebook aus schule entwendet', 'sachbeschädigung', 'waffenfund'].includes(missionName)) {
            // Die zusätzliche FuStW-Anforderung ist hier durch die Alternative abgedeckt.
            delete missionRequirements.police_cars;
            missionRequirements.oneof_police_patrol_or_civil_patrol = 1;
        }
        if (['62', '63', '71', '81', '122', '383', '418', '422', '476', '675', '683', '693', '865'].includes(String(mission.id)) || ['parkendes auto gerammt', 'einbruch in keller', 'motorradunfall', 'kind in pkw eingeschlossen', 'absicherung pannen-lkw', 'sachbeschädigung an pkw', 'angefahrener radfahrer', 'laubsauger außer kontrolle', 'kfz-diebstahl', 'kraftstoffdiebstahl', 'pkw blockiert straßenbahn'].includes(missionName)) {
            // Gewünschte Auswahl: genau ein FuStW ODER Polizeimotorrad.
            // Doppelte API-Anforderung und Zivilstreifen-Alternative für diesen Einsatz ersetzen.
            delete missionRequirements.police_cars;
            delete missionRequirements.oneof_police_patrol_or_civil_patrol_or_motorcycle;
            missionRequirements.oneof_police_patrol_or_motorcycle = 1;
        }
        const fieldFireRule = (String(mission.id) === '14' || missionName === 'kleiner feldbrand') && Number(missionRequirements.water_needed) === 2000;
        const areaFireRule = (['138', '140'].includes(String(mission.id)) || missionName === 'flächenbrand') && Number(missionRequirements.water_needed) === 3000;
        if (fieldFireRule || areaFireRule) {
            // Explizite Benutzerregel: zwei verschiedene Fahrzeuge, kein TLF als LF doppelt zählen.
            delete missionRequirements.water_needed;
            delete missionRequirements.firetrucks;
            missionRequirements.field_fire_lf = 1;
            if (areaFireRule) missionRequirements.area_fire_tlf = 1;
            if (fieldFireRule) {
                for (const key of ['brush_truck', 'wildfire_equipment']) {
                    missionRequirements[key] = Math.max(1, missionRequirements[key] ?? 0);
                    forcedChances.add(key);
                }
            }
        }
        if (String(mission.id) === '676' || missionName === 'von laub verstopfter gulli') {
            delete missionRequirements.firetrucks;
            missionRequirements.oneof_fire_engine_or_rescue = 1;
        }
        for (const [key, value] of Object.entries(missionRequirements)) {
            if (key === 'water_needed') continue;
            if (!nonempty(value)) continue;
            if (!forcedChances.has(key) && !includeChance(mission.chances, key, minimum)) continue;
            if (belowThreshold(key, progress)) continue;
            const n = Number(value);
            if (!TYPES[key] || !Number.isSafeInteger(n) || n < 0 || n > 500) unsupported.push(`${key}: ${describeValue(value)}`);
            else if (n) needed[key] = n;
        }
        const additional = mission.additional || {};
        for (const [key, value] of Object.entries(additional)) {
            if (key === 'average_min_fire_personnel' || key === 'pump_water_amount') continue;
            if (key === 'personnel_inclusions' && Object.hasOwn(additional, 'average_min_fire_personnel')) continue;
            // Für diesen Einsatz gilt die explizite Benutzerkombination statt Pumpenplanung.
            // Die vorgegebene Kombination ersetzt für diesen Einsatz die generische Personalplanung.
            // Tatsächliche Besatzung/Ausbildung bleibt eine Prüfung des Spiels.
            // Benutzerregel ersetzt die Personalplanung dieses Einsatzes durch ein Fahrzeug.
            // Die tatsächliche Besatzung muss weiterhin mindestens drei Personen betragen.
            if (nonempty(value) && /^(average_min_|personnel_|care_|pump_|vehicle_groups)/.test(key)) unsupported.push(`${key}: ${describeValue(value)}`);
        }
        const unknownPatients = actualPatients === null;
        const patients = unknownPatients ? 0 : actualPatients ?? (Number(additional.possible_patient || 0) > 0 ? NaN : 0);
        if (additional.patient_at_end_of_mission === true) needed.ambulances = 1;
        // Unklare Patientenzahl ist nie teilalarmierbar: lieber gar nichts als falsch planen.
        if (!Number.isSafeInteger(patients) || patients < 0 || patients > 500) throw Error('Patientenzahl dieses Einsatzes nicht verlässlich bestimmbar. Bitte manuell alarmieren.');
        else if (patients) {
            // Ausschließlich aktuell erkannte Patienten; optionale Einsatzmittel ab gewählter Schwelle.
            needed.ambulances = Math.max(needed.ambulances || 0, patients);
            // Einsatz 949: Tragehilfe ist ein patientenabhängiger Bedarf, kein unbekannter Fahrzeugtyp.
            if ((mushroomRescue || hunterRule) && mission.chances?.patient_other_treatment != null && includeChance(mission.chances, 'patient_other_treatment', minimum)) {
                needed.firetrucks = Math.max(needed.firetrucks || 0, 1);
            }
            if (mission.chances?.nef != null && includeChance(mission.chances, 'nef', minimum)) needed.nef = Math.max(needed.nef || 0, patients);
            if (mission.chances?.helicopter != null && includeChance(mission.chances, 'helicopter', minimum)) needed.helicopter = Math.max(needed.helicopter || 0, patients);
            if (patients >= 5) needed.lna = Math.max(needed.lna || 0, 1);
            if (patients >= 10) needed.orgl = Math.max(needed.orgl || 0, 1);
        }
        for (const [key, value] of Object.entries(mission.chances || {})) {
            if (key === 'ambulances' || key === 'water_needed' || replacedChances.has(key)) continue;
            if (smallAnimalRule && key === 'platform_trucks') continue;
            if ((mushroomRescue || hunterRule) && key === 'patient_other_treatment') continue;
            if (nonempty(value) && !['nef', 'helicopter', 'patient_transport'].includes(key) && includeChance(mission.chances, key, minimum) && !belowThreshold(key, progress) && !needed[key]) unsupported.push(`Wahrscheinlichkeit ohne zugeordneten Bedarf: ${key} (${describeValue(value)} %)`);
        }
        for (const key of Object.keys(needed).filter(k => k.startsWith('oneof_'))) {
            if (Object.keys(needed).some(k => k !== key && TYPES[k][1].some(type => TYPES[key][1].includes(type)))) {
                // Bei Teilalarmierung nicht raten, wie das Spiel die Alternative zählt: manuell ausweisen.
                unsupported.push(`überlappende Alternativanforderung ${TYPES[key][0]} (${key}): ${needed[key]}`);
                delete needed[key];
            }
        }
        if (!unsupported.length && !Object.keys(needed).length && !Object.keys(mission.requirements).length && !additional.average_min_fire_personnel && !additional.pump_water_amount && !patients && !(Number(additional.possible_patient || 0) > 0 && (unknownPatients || actualPatients === 0))) throw Error('Keine unterstützten Fahrzeuganforderungen gefunden.');
        return { needed, unsupported };
    }

    function requirements(mission, progress = null, minimum = MIN_CHANCE, actualPatients = undefined) {
        const { needed, unsupported } = requirementsDetailed(mission, progress, minimum, actualPatients);
        if (unsupported.length) throw Error(`Sonderanforderungen noch nicht unterstützt: ${unsupported.join(', ')}. Bitte manuell alarmieren.`);
        return needed;
    }

    function plan(needed, available, assigned) {
        const chosen = [];
        const missing = [];
        const used = new Set(assigned.map(v => v.id));
        const covered = [...assigned];
        // Anhänger-Zuordnungen einer früheren Planung verwerfen.
        for (const v of available) { delete v.towing; delete v.towedBy; }
        // Bei den LF/RW-Sonderregeln deckt ein HLF beide Rollen ab. Innerhalb derselben
        // Verfügbarkeitsgruppe bevorzugen, solange noch beide Rollen fehlen.
        const preferHLF = ((needed.small_oil_firetruck && needed.small_oil_rescue) ||
            (needed.flooded_basement_firetruck && needed.flooded_basement_rescue) ||
            (needed.lf_rw_firetruck && needed.lf_rw_rescue)) &&
            !assigned.some(v => LF.includes(v.type) || RW.includes(v.type));
        const preferMedical = needed.truck_patient_transport && needed.truck_patient_doctor &&
            !assigned.some(v => [28, 29, 74, 31].includes(v.type));
        const combinedScore = v => Number(Boolean(preferHLF && LF.includes(v.type) && RW.includes(v.type))) +
            Number(Boolean(preferMedical && [74, 31].includes(v.type)));
        const candidates = (preferHLF || preferMedical) ? [...available].sort((a, b) =>
            Number(a.mode === 'queued') - Number(b.mode === 'queued') ||
            combinedScore(b) - combinedScore(a)) : available;
        // Engere Anforderungen zuerst. HLF zählt gleichzeitig als LF und RW.
        const entries = Object.entries(needed).sort((a, b) => TYPES[a[0]][1].length - TYPES[b[0]][1].length);
        // Zugfahrzeuge, die schon für einen Anhänger dieser Planung reserviert sind.
        const reserved = new Set();
        for (const [key, amount] of entries) {
            // types: zählt als Deckung (auch Anhänger vor Ort/auf Anfahrt); pickTypes: darf der Helfer alarmieren.
            const [label, types, pickTypes = types] = TYPES[key];
            let deficit = Math.max(0, amount - covered.filter(v => types.includes(v.type) || v.cargoRole === key).length);
            // Bei Anhänger-Anforderungen (NEA) die bevorzugten Typen zuerst (z. B. NEA 50 vor NEA 200).
            const towed = pickTypes.some(isTowable);
            const rank = v => Number(v.mode === 'queued') * 1000 + (pickTypes.includes(v.type) ? pickTypes.indexOf(v.type) : 999);
            const pool = towed ? [...candidates].sort((a, b) => rank(a) - rank(b)) : candidates;
            for (const vehicle of pool) {
                if (!deficit) break;
                if (used.has(vehicle.id) || !(pickTypes.includes(vehicle.type) || vehicle.cargoRole === key)) continue;
                // Anhänger nur mit freiem Zugfahrzeug; das Zugfahrzeug wird mit alarmiert und zählt selbst mit.
                let tractor = null;
                if (TRAILERS.includes(vehicle.type)) {
                    tractor = findTractor(vehicle, available, reserved);
                    if (!tractor) continue;
                    reserved.add(tractor.id);
                }
                used.add(vehicle.id);
                chosen.push(vehicle);
                covered.push(vehicle);
                deficit--;
                if (tractor) {
                    vehicle.towedBy = tractor.id;
                    if (!used.has(tractor.id)) {
                        tractor.towing = vehicle.id;
                        used.add(tractor.id);
                        chosen.push(tractor);
                        covered.push(tractor);
                    }
                }
            }
            if (deficit) missing.push(`${label}: ${deficit}`);
        }
        return { chosen, missing };
    }

    function cargoLabel(text) {
        const match = String(text).trim().match(/^RC-Modul:\s*(Öl|Atemschutz|Schlauch\s*\/\s*Wasser)\s*\[(\d+)\]$/i);
        if (!match) return null;
        const name = match[1].toLocaleLowerCase('de-DE');
        const role = name === 'öl' ? 'gwoil' : name === 'atemschutz' ? 'mobile_air_vehicles' : 'water_tankers';
        const size = Number(match[2]);
        if (size !== (role === 'gwoil' ? 10 : 20)) return null;
        return { role, size };
    }

    const CARGO_ROLES = ['gwoil', 'water_tankers', 'mobile_air_vehicles'];

    // Rollen, die GW-L-Module noch abdecken müssten (Bedarf minus bereits abgedeckt).
    function openCargoRoles(needed, list, assigned) {
        const all = [...assigned, ...list];
        return new Set(CARGO_ROLES.filter(role => needed[role] &&
            all.filter(v => TYPES[role][1].includes(v.type) || v.cargoRole === role).length < needed[role]));
    }

    async function cargoFallback(needed, own, stillSame, result, activity) {
        if (!result.missing.length) return result;
        const assigned = assignedVehicles(own);
        // Nur wenn wirklich GW-Öl/Schlauchwagen/GW-A fehlen – nicht schon, weil z. B. eine Drehleiter fehlt.
        if (!openCargoRoles(needed, result.chosen, assigned).size) return result;
        const candidates = availableVehicles(own).filter(v => [104, 105].includes(v.type) && v.state === 2);
        const extra = [];
        for (const v of candidates) {
            if (!stillSame()) throw Error('Einsatz geändert. Bitte erneut prüfen.');
            const open = openCargoRoles(needed, [...result.chosen, ...extra], assigned);
            if (!open.size) break; // Bedarf gedeckt: keine weiteren GW-L aufklappen.
            const row = v.box.closest('tr');
            if (!row) continue;
            const controls = () => [...row.querySelectorAll('button, a, input[type="button"]')];
            const opener = controls().find(b => /^Ladung anzeigen$/i.test((b.textContent || b.value || '').trim()));
            if (opener && !opener.disabled) {
                await waitForAjax(() => /RC-Modul:/.test(row.textContent), () => opener.click(), 1500, activity);
            }
            const capacity = row.textContent.match(/\b(\d+)\s*\/\s*(20|30)\b/);
            // Testversion: nur leere GW-L auf der Wache, ein Modul pro Fahrzeug.
            if (!capacity || Number(capacity[1]) !== 0) continue;
            const cargoBoxes = [...row.querySelectorAll('input[type="checkbox"]')].filter(b => b !== v.box);
            if (cargoBoxes.some(b => b.checked)) continue;
            for (const box of cargoBoxes) {
                if (box.disabled) continue;
                const label = box.labels?.[0]?.textContent || box.closest('label')?.textContent || box.parentElement?.textContent;
                const cargo = cargoLabel(label);
                if (!cargo || cargo.size > Number(capacity[2]) || !open.has(cargo.role)) continue;
                const test = { ...v, cargoRole: cargo.role, cargoBox: box, cargoRow: row, cargoSize: cargo.size };
                const next = plan(needed, [...result.chosen, ...extra, test], assignedVehicles(own));
                if (!next.chosen.some(x => x === test)) continue;
                extra.push(test);
                break;
            }
        }
        return plan(needed, [...result.chosen, ...extra], assignedVehicles(own));
    }

    function cargoApplied(v) {
        const id = v.cargoBox?.getAttribute?.('data-equipment-id');
        if (!id || !v.cargoBox.checked) return false;
        const inputs = [...v.cargoRow.querySelectorAll('.equipment-input')].filter(input => !input.disabled);
        const capacity = v.cargoRow.textContent.match(/\b(\d+)\s*\/\s*(20|30)\b/);
        return inputs.length === 1 && inputs[0].getAttribute('data-equipment-id') === id &&
            !!capacity && Number(capacity[1]) === v.cargoSize;
    }

    async function confirmCargo(v, stillSame) {
        if (!v.cargoBox) return;
        const box = v.cargoBox;
        if (!stillSame() || !box.isConnected || box.disabled || box.checked || v.box.checked || vehicleState(v.box, v) !== 2) throw Error('GW-L oder Beladung geändert. Bitte erneut prüfen.');
        box.click();
        if (!box.checked) throw Error('RC-Modul ließ sich nicht auswählen.');
        // Aktuelle Spieloberfläche übernimmt das Modul im change-Handler und aktiviert
        // dessen equipment-input für das Alarmierungsformular; kein Bestätigungsknopf.
        if (cargoApplied(v)) { v.cargoAutoApplied = true; return; }
        const buttons = [...v.cargoRow.querySelectorAll('button, a, input[type="button"], input[type="submit"]')];
        const confirm = buttons.find(b => /^Ladung bestätigen$/i.test((b.textContent || b.value || '').trim()) && !b.disabled && b.getClientRects().length);
        if (!confirm) {
            if (box.isConnected && box.checked) box.click();
            throw Error('GW-L-Test: „Ladung bestätigen“ nicht erkannt. Es wurde nichts alarmiert.');
        }
        const success = await waitForDOM(() => {
            const capacity = v.cargoRow.textContent.match(/\b(\d+)\s*\/\s*(20|30)\b/);
            return capacity && Number(capacity[1]) === v.cargoSize &&
                (!confirm.isConnected || confirm.disabled || !confirm.getClientRects().length);
        }, () => confirm.click(), 5000, v.cargoRow);
        if (!success || !stillSame()) throw Error('GW-L-Beladung nicht eindeutig bestätigt. Nichts alarmiert; Beladung bitte im Spiel prüfen.');
    }

    function mountSettings() {
        function attach() {
            if (document.getElementById('lss-einsatzhelfer-settings-open')) return true;
            if (!document.querySelector('#map, #mission_list') && !window.user_id) return false;
            const opener = document.createElement('button');
            opener.id = 'lss-einsatzhelfer-settings-open';
            opener.type = 'button';
            opener.textContent = '⚙ Einsatzhelfer';
            opener.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:1040;padding:10px 15px;border:1px solid #264c65;border-radius:8px;background:#173649;color:white;font:600 14px system-ui;box-shadow:0 3px 12px #0003;cursor:pointer';
            const dialog = document.createElement('dialog');
            dialog.id = 'lss-einsatzhelfer-settings';
            dialog.setAttribute('aria-labelledby', 'lss-settings-heading');
            dialog.style.cssText = 'width:480px;max-width:calc(100vw - 32px);max-height:85vh;overflow:auto;padding:24px;border:1px solid #b9ccd7;border-radius:12px;background:#fff;color:#173649;font:14px/1.5 system-ui;box-shadow:0 18px 70px #0005';
            dialog.innerHTML = `
                <style>
                  #lss-einsatzhelfer-settings::backdrop { background:rgba(10,25,40,.5); }
                  #lss-einsatzhelfer-settings label { display:block;margin:18px 0 5px;font-weight:600; }
                  #lss-einsatzhelfer-settings select, #lss-einsatzhelfer-settings input { width:100%;padding:9px;border:1px solid #a7bdcc;border-radius:6px;background:white;color:#173649;font:inherit;box-sizing:border-box;height:auto; }
                  #lss-einsatzhelfer-settings small { display:block;color:#526b7b;margin-top:5px; }
                  #lss-einsatzhelfer-settings button { padding:8px 12px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;font:inherit;cursor:pointer; }
                  #lss-einsatzhelfer-settings button[type=submit] { background:#21713b;color:white;border-color:#21713b; }
                </style>
                <h2 id="lss-settings-heading" style="font-size:21px;margin:0">Einsatzhelfer · Einstellungen</h2>
                <p style="margin:6px 0 12px;color:#526b7b">Gilt für deine Einsatzfenster in diesem Browser.<br>
                  <span id="lss-settings-version" style="display:inline-block;margin-top:4px;padding:1px 8px;border-radius:10px;background:#e3ecf1;color:#173649;font-size:12px;font-weight:600">Version ${SCRIPT_VERSION}</span></p>
                <p style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" id="lss-settings-aao">📋 Einsatz-AAO verwalten …</button><button type="button" id="lss-settings-stats">📊 Statistik</button></p>
                <small>Pro Einsatzart festlegen, welche Fahrzeuge der Helfer schickt. Nicht angepasste Einsätze laufen automatisch wie bisher.</small>
                <form>
                  <label for="lss-settings-beginner">Anfängerregeln</label>
                  <select id="lss-settings-beginner"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Berücksichtigt die Wachenschwellen bei automatisch erkannten eigenen Einsätzen.</small>
                  <label for="lss-settings-queued">Weiteralarmierung</label>
                  <select id="lss-settings-queued"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Ergänzt bei fehlenden freien Fahrzeugen passende Fahrzeuge für einen Folgeeinsatz.</small>
                  <label for="lss-settings-chance">Optionale Fahrzeuge ab Wahrscheinlichkeit (%)</label>
                  <input id="lss-settings-chance" type="number" min="0" max="100" step="1" required>
                  <small>Standard: 50 %. Fester Bedarf bleibt erhalten. Bei 0 % werden alle möglichen Anforderungen berücksichtigt; unmögliche Anforderungen (0 % Chance) entfallen weiterhin.</small>
                  <label for="lss-settings-partial">Teilalarmierung bei Sonderanforderungen</label>
                  <select id="lss-settings-partial"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>An: Unterstützte Fahrzeuge werden alarmiert; was der Helfer nicht abdeckt (z. B. Personal, unbekannte Fahrzeugtypen), steht als „manuell“ darunter. Aus: Solche Einsätze werden komplett übersprungen.</small>
                  <label for="lss-settings-autocheck">Beim Öffnen automatisch prüfen</label>
                  <select id="lss-settings-autocheck"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Zeigt den Bedarf sofort an. Nur lesen: kein Nachladen, kein Tab-Wechsel, keine Alarmierung.</small>
                  <label for="lss-settings-missing">Rote Meldung „Fehlende Fahrzeuge“ beachten</label>
                  <select id="lss-settings-missing"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Was das Spiel dort als fehlend meldet, wird zusätzlich nachalarmiert – auch unter deiner Wahrscheinlichkeitsschwelle. Fahrzeuge auf Anfahrt werden angerechnet.</small>
                  <label for="lss-settings-listbuttons">Knopf „⚡ Helfer“ in der Einsatzliste</label>
                  <select id="lss-settings-listbuttons"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Alarmiert einen Einsatz direkt aus der Liste, ohne Fenster (Einsatz wird unsichtbar geladen). Mehrere Klicks werden nacheinander abgearbeitet. Änderung gilt nach Neuladen der Seite.</small>
                  <label for="lss-settings-eventhint">Hinweis auf Event-Gegenstände (Ostereier, Weihnachten …)</label>
                  <select id="lss-settings-eventhint"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Markiert Event-Gegenstände zum Einsammeln im Einsatzfenster je nach Event farbig (🎅 Weihnachten, 🥚 Ostern, 🎃 Halloween …) und meldet sie in der Einsatzliste. Eingesammelt wird nur per eigenem Klick; „Alarmieren &amp; weiter“ schaltet dann nicht weiter. Abzeichen zählen nicht; Fehlerkennungen im Hinweis mit „Kein Gegenstand – ausblenden“ abstellen.</small>
                  <p style="margin:6px 0 0"><button type="button" id="lss-settings-eventreset">Ausgeblendete Event-Elemente zurücksetzen</button></p>
                  <label for="lss-settings-speech">Sprechwünsche abarbeiten (Knopf „🗣 Sprechwunsch“)</label>
                  <select id="lss-settings-speech"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Öffnet das Fahrzeug mit Sprechwunsch im Spielfenster; das Ziel (Krankenhaus, Zelle …) wählst du dort selbst. Änderung gilt nach Neuladen der Seite.</small>
                  <label for="lss-settings-speechnext">Nach Zielauswahl automatisch nächsten Sprechwunsch öffnen</label>
                  <select id="lss-settings-speechnext"><option value="on">An</option><option value="off">Aus</option></select>
                  <label for="lss-settings-hotkeys">Tastenkürzel im Einsatzfenster</label>
                  <select id="lss-settings-hotkeys"><option value="on">An</option><option value="off">Aus</option></select>
                  <small>Alt+A = Bedarf alarmieren, Alt+W = alarmieren und weiter zum nächsten Einsatz, Alt+P = Bedarf prüfen, Alt+S = nächster Sprechwunsch (Hauptseite und Fahrzeugfenster). Das Einsatzfenster erhält dafür beim Öffnen den Fokus (nicht, während du tippst).</small>
                  <p data-save-status role="status" style="min-height:22px;margin:16px 0 8px"></p>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end">
                    <button type="button" data-defaults>Standardwerte</button>
                    <button type="button" data-close>Schließen</button>
                    <button type="submit">Speichern</button>
                  </div>
                </form>`;
            const beginner = dialog.querySelector('#lss-settings-beginner');
            const queued = dialog.querySelector('#lss-settings-queued');
            const chance = dialog.querySelector('#lss-settings-chance');
            const partial = dialog.querySelector('#lss-settings-partial');
            const autoCheck = dialog.querySelector('#lss-settings-autocheck');
            const hotkeys = dialog.querySelector('#lss-settings-hotkeys');
            const missingText = dialog.querySelector('#lss-settings-missing');
            const listButtons = dialog.querySelector('#lss-settings-listbuttons');
            const eventHint = dialog.querySelector('#lss-settings-eventhint');
            const speechHelper = dialog.querySelector('#lss-settings-speech');
            const speechAutoNext = dialog.querySelector('#lss-settings-speechnext');
            const eventReset = dialog.querySelector('#lss-settings-eventreset');
            const updateEventReset = () => {
                const n = readEventIgnore(window.localStorage).size;
                eventReset.textContent = `Ausgeblendete Event-Elemente zurücksetzen (${n})`;
                eventReset.disabled = n === 0;
            };
            eventReset.addEventListener('click', () => {
                try { window.localStorage.removeItem(EVENT_IGNORE_KEY); } catch { /* egal */ }
                updateEventReset();
            });
            dialog.addEventListener('focusin', updateEventReset);
            updateEventReset();
            dialog.querySelector('#lss-settings-stats').addEventListener('click', () => {
                dialog.close();
                openStatistics(document);
            });
            dialog.querySelector('#lss-settings-aao').addEventListener('click', () => {
                dialog.close();
                openAaoManager(document);
            });
            const feedback = dialog.querySelector('[data-save-status]');
            function fill(s) {
                beginner.value = s.beginner ? 'on' : 'off';
                queued.value = s.queued ? 'on' : 'off';
                chance.value = String(s.minChance);
                partial.value = s.partial ? 'on' : 'off';
                autoCheck.value = s.autoCheck ? 'on' : 'off';
                hotkeys.value = s.hotkeys ? 'on' : 'off';
                missingText.value = s.missingText ? 'on' : 'off';
                listButtons.value = s.listButtons ? 'on' : 'off';
                eventHint.value = s.eventHint ? 'on' : 'off';
                speechHelper.value = s.speechHelper ? 'on' : 'off';
                speechAutoNext.value = s.speechAutoNext ? 'on' : 'off';
            }
            opener.addEventListener('click', () => {
                if (dialog.open) return;
                feedback.textContent = '';
                try { fill(readSettings(window.localStorage)); }
                catch { fill(DEFAULT_SETTINGS); feedback.textContent = 'Browserspeicher nicht zugänglich. Einstellungen können derzeit nicht gespeichert werden.'; }
                dialog.showModal();
            });
            dialog.querySelector('form').addEventListener('submit', event => {
                event.preventDefault();
                if (!event.currentTarget.reportValidity()) return;
                try {
                    writeSettings(window.localStorage, { beginner: beginner.value === 'on', queued: queued.value === 'on', minChance: Number(chance.value),
                        partial: partial.value === 'on', autoCheck: autoCheck.value === 'on', hotkeys: hotkeys.value === 'on',
                        missingText: missingText.value === 'on', listButtons: listButtons.value === 'on',
                        eventHint: eventHint.value === 'on', speechHelper: speechHelper.value === 'on',
                        speechAutoNext: speechAutoNext.value === 'on' });
                    feedback.textContent = 'Gespeichert. Gilt ab dem nächsten Prüfen oder Alarmieren, auch in bereits geöffneten Einsatzfenstern.';
                } catch { feedback.textContent = 'Speichern fehlgeschlagen. Bitte den Browserspeicher für diese Seite erlauben.'; }
            });
            dialog.querySelector('[data-defaults]').addEventListener('click', () => {
                fill(DEFAULT_SETTINGS); feedback.textContent = 'Standardwerte eingesetzt. Zum Übernehmen speichern.';
            });
            dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
            dialog.addEventListener('close', () => opener.focus());
            document.body.append(opener, dialog);
            return true;
        }
        if (attach()) return;
        const observer = new MutationObserver(() => { if (attach()) observer.disconnect(); });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    // ---- Statistik ----
    // Gebäudetypen (laut LSSM-Gebäudeliste) → [Name, Bereich].
    const BUILDING_TYPES = {
        0: ['Feuerwache', 'Feuerwehr'], 1: ['Feuerwehrschule', 'Feuerwehr'], 2: ['Rettungswache', 'Rettungsdienst'],
        3: ['Rettungsschule', 'Rettungsdienst'], 4: ['Krankenhaus', 'Krankenhäuser'], 5: ['Rettungshubschrauber-Station', 'Rettungsdienst'],
        6: ['Polizeiwache', 'Polizei'], 7: ['Leitstelle', 'Leitstellen'], 8: ['Polizeischule', 'Polizei'], 9: ['THW-Ortsverband', 'THW'],
        10: ['THW-Bundesschule', 'THW'], 11: ['Bereitschaftspolizei', 'Polizei'], 12: ['Schnelleinsatzgruppe (SEG)', 'Rettungsdienst'],
        13: ['Polizeihubschrauberstation', 'Polizei'], 14: ['Bereitstellungsraum', 'Sonstiges'], 15: ['Wasserrettung', 'Rettungsdienst'],
        16: ['Verbandszellen', 'Polizei'], 17: ['Polizei-Sondereinheiten', 'Polizei'], 18: ['Feuerwache (Kleinwache)', 'Feuerwehr'],
        19: ['Polizeiwache (Kleinwache)', 'Polizei'], 20: ['Rettungswache (Kleinwache)', 'Rettungsdienst'],
        21: ['Rettungshundestaffel', 'Rettungsdienst'], 22: ['Großer Komplex', 'Sonstiges'], 23: ['Kleiner Komplex', 'Sonstiges'],
        24: ['Reiterstaffel', 'Polizei'], 25: ['Bergrettungswache', 'Rettungsdienst'], 26: ['Seenotrettungswache', 'Seenotrettung'],
        27: ['Schule für Seefahrt und Seenotrettung', 'Seenotrettung'], 28: ['Hubschrauberstation (Seenotrettung)', 'Seenotrettung'],
        29: ['Autobahnpolizei', 'Polizei'],
    };
    const SCHOOL_TYPES = { 1: 'Feuerwehr', 3: 'Rettungsdienst', 8: 'Polizei', 10: 'THW', 27: 'Seenotrettung' };
    const ORG_ORDER = ['Feuerwehr', 'Rettungsdienst', 'Polizei', 'THW', 'Seenotrettung', 'Krankenhäuser', 'Leitstellen', 'Sonstiges'];
    const ORG_ICONS = { Feuerwehr: '🚒', Rettungsdienst: '🚑', Polizei: '🚓', THW: '🛠️', Seenotrettung: '⚓', 'Krankenhäuser': '🏥', Leitstellen: '🎧', Sonstiges: '🏗️' };
    const FMS_LABELS = { 1: 'Frei (Funk)', 2: 'Frei (Wache)', 3: 'Anfahrt', 4: 'Am Einsatz', 5: 'Sprechwunsch', 6: 'Außer Dienst', 7: 'Transport', 8: 'Am Transportziel' };
    // Kategorien der Tagesübersicht (angelehnt an LSSM dailyCreditsSummary).
    const CREDIT_CATEGORIES = [
        ['Fahrzeuge & Ausrüstung', /Fahrzeug (gekauft|umgerüstet)|Ausrüstung gekauft/u],
        ['Gebäude & Ausbau', /Gebäude gebaut|Rückerstattung Gebäude|Gebäude abgerissen|Wache (erweitert|ausgebaut)|Abbrechen:|Spezialisierung (abgebrochen|gebaut)|Gebäudekomplex/u],
        ['Ausbildung', /Ausbildung( fremdes)? Personal|Lehrgang/u],
        ['Patienten', /Patienten Behandlung|Krankenhaus - Verbandseinlieferung/u],
        ['Gefangene', /Gefangenen? transportiert|Polizei - Verbandseinlieferung/u],
        ['Verbandseinsätze', /^\[Verband\]/u],
        ['Aufgaben & Boni', /Erfüllte Aufgabe|Täglicher Login-Bonus|Belohnung für das Verbands-Event/u],
    ];
    const OTHER_CREDITS = 'Einsätze & Sonstiges';

    const creditNumber = text => {
        const match = String(text ?? '').replace(/[.\s ]/g, '').match(/[-−–]?\d+/);
        return match ? Number(match[0].replace(/[−–]/, '-')) : 0;
    };

    // Tagesübersicht /credits/daily: Spalten Gesamt | Durchschnitt | Anzahl | Beschreibung.
    function parseDailyCredits(html, Parser = DOMParser) {
        const doc = new Parser().parseFromString(html, 'text/html');
        const rows = [...doc.querySelectorAll('#daily_table tbody tr')];
        if (!doc.querySelector('#daily_table')) return null;
        return rows.map(row => ({
            total: creditNumber(row.children[0]?.textContent), amount: creditNumber(row.children[2]?.textContent),
            desc: (row.children[3]?.textContent || '').trim(),
        })).filter(row => row.desc);
    }

    function summarizeDaily(rows) {
        if (!rows) return null;
        const categories = new Map();
        let income = 0, expenses = 0;
        for (const row of rows) {
            if (row.total > 0) income += row.total; else expenses += row.total;
            const name = CREDIT_CATEGORIES.find(([, re]) => re.test(row.desc))?.[0] || OTHER_CREDITS;
            const entry = categories.get(name) || { name, total: 0, amount: 0 };
            entry.total += row.total; entry.amount += row.amount;
            categories.set(name, entry);
        }
        const top = [...rows].filter(r => r.total > 0).sort((a, b) => b.total - a.total).slice(0, 5);
        return { income, expenses, net: income + expenses, categories: [...categories.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total)), top };
    }

    function computeStats({ buildings = [], vehicles = [], user = null, daily = null } = {}) {
        const orgs = Object.fromEntries(ORG_ORDER.map(name => [name, { name, buildings: 0, personnel: 0, target: 0, vehicles: 0 }]));
        const perType = new Map();
        const buildingOrg = new Map();
        const vehicleCount = new Map();
        for (const v of vehicles) vehicleCount.set(String(v.building_id), (vehicleCount.get(String(v.building_id)) || 0) + 1);
        const totals = { buildings: buildings.length, personnel: 0, target: 0, hiring: 0, extensionsBuilt: 0, extensionsBuilding: 0,
            disabled: 0, small: 0, shared: 0, beds: 0, cells: 0, classrooms: 0 };
        const schools = new Map();
        let biggest = null, mostVehicles = null;
        for (const b of buildings) {
            const type = Number(b.building_type);
            const [caption, org] = BUILDING_TYPES[type] || [`Gebäudetyp ${type}`, 'Sonstiges'];
            buildingOrg.set(String(b.id), org);
            const personnel = Number(b.personal_count) || 0;
            const target = Number(b.personal_count_target) || 0;
            const exts = Array.isArray(b.extensions) ? b.extensions : [];
            const built = exts.filter(e => e.available !== false);
            const building = exts.length - built.length;
            const t = perType.get(type) || { type, caption, org, count: 0, personnel: 0, extensions: 0, list: [] };
            t.count++; t.personnel += personnel; t.extensions += built.length;
            const nVehicles = vehicleCount.get(String(b.id)) || 0;
            t.list.push({ id: b.id, caption: String(b.caption || caption), personnel, target, extensions: built.length, building, vehicles: nVehicles, enabled: b.enabled !== false });
            perType.set(type, t);
            const o = orgs[org] || orgs.Sonstiges;
            o.buildings++; o.personnel += personnel; o.target += target;
            totals.personnel += personnel; totals.target += target;
            if (Number(b.hiring_phase) > 0) totals.hiring++;
            totals.extensionsBuilt += built.length; totals.extensionsBuilding += building;
            if (b.enabled === false) totals.disabled++;
            if (b.small_building) totals.small++;
            if (b.is_alliance_shared) totals.shared++;
            if (type === 4) totals.beds += 10 + (built.some(e => /Großkrankenhaus/.test(e.caption)) ? 10 : 0);
            totals.cells += (type === 16 ? 1 : 0) + built.filter(e => /^Zelle/.test(e.caption)).length +
                10 * built.filter(e => /Großgewahrsam/.test(e.caption)).length;
            if (SCHOOL_TYPES[type]) {
                const rooms = 1 + built.filter(e => /Klassenraum/.test(e.caption)).length;
                const s = schools.get(type) || { name: SCHOOL_TYPES[type], caption, count: 0, classrooms: 0 };
                s.count++; s.classrooms += rooms; totals.classrooms += rooms;
                schools.set(type, s);
            }
            if (!biggest || personnel > biggest.personnel) biggest = { caption: String(b.caption || caption), personnel };
            if (!mostVehicles || nVehicles > mostVehicles.vehicles) mostVehicles = { caption: String(b.caption || caption), vehicles: nVehicles };
        }
        const status = {};
        let trailers = 0;
        for (const v of vehicles) {
            const fms = Number(v.fms_real ?? v.fms_show);
            status[fms] = (status[fms] || 0) + 1;
            const org = buildingOrg.get(String(v.building_id));
            if (org) orgs[org].vehicles++;
            if (TRAILERS.includes(Number(v.vehicle_type))) trailers++;
        }
        const stations = buildings.filter(b => ![1, 3, 4, 7, 8, 10, 14, 22, 23, 27].includes(Number(b.building_type))).length;
        return {
            user, totals, stations,
            orgs: ORG_ORDER.map(name => orgs[name]).filter(o => o.buildings || o.vehicles),
            types: [...perType.values()].sort((a, b) => b.count - a.count || a.caption.localeCompare(b.caption, 'de')),
            schools: [...schools.values()],
            vehicles: { total: vehicles.length, status, trailers },
            fun: { biggest: biggest?.personnel ? biggest : null, mostVehicles: mostVehicles?.vehicles ? mostVehicles : null,
                avgPersonnel: stations ? Math.round(totals.personnel / Math.max(1, stations)) : 0,
                vehiclesPerStation: stations ? Math.round(vehicles.length / stations * 10) / 10 : 0 },
            daily: summarizeDaily(daily),
        };
    }

    async function loadStatsData() {
        const json = async url => {
            const response = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (!response.ok) throw Error(`${url}: HTTP ${response.status}`);
            return response.json();
        };
        const settle = promise => promise.then(value => ({ value }), error => ({ error }));
        const [buildings, vehicles, user, daily] = await Promise.all([
            settle(json('/api/buildings')),
            settle(json('/api/vehicles')),
            settle(json('/api/userinfo').catch(() => json('/api/credits'))),
            settle(fetch('/credits/daily', { credentials: 'same-origin' }).then(r => { if (!r.ok) throw Error(`HTTP ${r.status}`); return r.text(); }).then(html => parseDailyCredits(html))),
        ]);
        const errors = [['Gebäude', buildings], ['Fahrzeuge', vehicles], ['Credits', user], ['Tagesübersicht', daily]]
            .filter(([, r]) => r.error || r.value == null).map(([name]) => name);
        return {
            stats: computeStats({
                buildings: Array.isArray(buildings.value) ? buildings.value : [],
                vehicles: Array.isArray(vehicles.value) ? vehicles.value : Array.isArray(vehicles.value?.result) ? vehicles.value.result : [],
                user: user.value || null, daily: daily.value || null,
            }),
            errors,
        };
    }

    const fmt = n => Number(n || 0).toLocaleString('de-DE');

    function renderStats(doc, body, { stats: s, errors }) {
        const card = (icon, label, value, sub = '', color = '#173649') => el(doc, 'div', { style: 'flex:1 1 140px;padding:10px 12px;border:1px solid #d4e1e8;border-radius:10px;background:#f7fafc' },
            el(doc, 'div', { style: 'font-size:12px;color:#526b7b' }, `${icon} ${label}`),
            el(doc, 'div', { style: `font-size:22px;font-weight:700;color:${color}` }, value),
            sub ? el(doc, 'div', { style: 'font-size:12px;color:#526b7b' }, sub) : '');
        const section = (title, ...children) => el(doc, 'section', { style: 'margin-top:16px' },
            el(doc, 'h3', { style: 'font-size:15px;margin:0 0 6px;border-bottom:1px solid #e3ecf1;padding-bottom:3px' }, title), ...children);
        const bars = (rows, max, textWidth = 120) => el(doc, 'div', {}, ...rows.map(([label, value, text, color = '#2f7fb0']) => el(doc, 'div', { style: 'display:flex;align-items:center;gap:8px;margin:3px 0;font-size:13px' },
            el(doc, 'span', { style: 'flex:0 0 190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: label }, label),
            el(doc, 'span', { style: 'flex:1;height:10px;background:#eef3f6;border-radius:5px;overflow:hidden' },
                el(doc, 'span', { style: `display:block;height:100%;width:${max ? Math.max(2, Math.round(Math.abs(value) / max * 100)) : 0}%;background:${color}` })),
            el(doc, 'span', { style: `flex:0 0 ${textWidth}px;text-align:right;font-variant-numeric:tabular-nums` }, text ?? fmt(value)))));
        body.replaceChildren();
        if (errors.length) body.append(el(doc, 'p', { style: 'color:#9a3412;margin:4px 0' }, `Nicht geladen: ${errors.join(', ')} – die übrigen Werte stimmen trotzdem.`));
        const u = s.user;
        if (u) body.append(el(doc, 'p', { style: 'margin:2px 0 8px;color:#526b7b' },
            `${u.user_name || ''}${u.user_level_title ? ` · ${u.user_level_title}` : ''}${u.user_toplist_position ? ` · Platz ${fmt(u.user_toplist_position)} der Toplist` : ''}`));
        const cards = el(doc, 'div', { style: 'display:flex;flex-wrap:wrap;gap:8px' });
        if (u) cards.append(card('💰', 'Credits', fmt(u.credits_user_current), `insgesamt verdient: ${fmt(u.credits_user_total)}`));
        if (u?.coins_user_current != null) cards.append(card('🪙', 'Coins', fmt(u.coins_user_current)));
        cards.append(card('🏢', 'Gebäude', fmt(s.totals.buildings), `davon ${fmt(s.stations)} Wachen`),
            card('👥', 'Personal', fmt(s.totals.personnel), s.totals.hiring ? `${fmt(s.totals.hiring)} Gebäude werben gerade an` : ''),
            card('🚒', 'Fahrzeuge', fmt(s.vehicles.total), s.vehicles.trailers ? `davon ${fmt(s.vehicles.trailers)} Anhänger/AB` : ''));
        if (s.daily) cards.append(card('📈', 'Einnahmen heute', fmt(s.daily.income), '', '#21713b'),
            card('📉', 'Ausgaben heute', fmt(-s.daily.expenses), '', '#b42318'),
            card('🧮', 'Bilanz heute', `${s.daily.net >= 0 ? '+' : ''}${fmt(s.daily.net)}`, '', s.daily.net >= 0 ? '#21713b' : '#b42318'));
        body.append(cards);

        if (s.orgs.length) {
            const max = Math.max(...s.orgs.map(o => o.buildings));
            body.append(section('Bereiche', bars(s.orgs.map(o => [`${ORG_ICONS[o.name] || ''} ${o.name}`, o.buildings,
                `${fmt(o.buildings)} Geb. · ${fmt(o.personnel)} Pers. · ${fmt(o.vehicles)} Fzg.`]), max, 240)));
        }
        if (s.types.length) {
            const list = el(doc, 'div', {});
            for (const t of s.types) {
                const details = el(doc, 'details', { style: 'margin:2px 0' },
                    el(doc, 'summary', { style: 'cursor:pointer' }, `${t.caption}: ${fmt(t.count)}`,
                        el(doc, 'span', { style: 'color:#526b7b' }, ` · ${fmt(t.personnel)} Personal · ${fmt(t.extensions)} Erweiterungen`)));
                details.addEventListener('toggle', () => {
                    if (!details.open || details.dataset.filled) return;
                    details.dataset.filled = '1';
                    const table = el(doc, 'table', { style: 'width:100%;border-collapse:collapse;font-size:12px;margin:4px 0 8px' },
                        el(doc, 'tr', { style: 'text-align:left;color:#526b7b' }, ...['Name', 'Personal', 'Fahrzeuge', 'Erweiterungen'].map(h => el(doc, 'th', { style: 'padding:2px 4px' }, h))));
                    for (const b of [...t.list].sort((a, b2) => a.caption.localeCompare(b2.caption, 'de'))) {
                        table.append(el(doc, 'tr', { style: `border-top:1px solid #eef3f6${b.enabled ? '' : ';color:#98a2b3'}` },
                            el(doc, 'td', { style: 'padding:2px 4px' }, el(doc, 'a', { href: `/buildings/${b.id}`, className: 'lightbox-open', onclick: () => doc.getElementById('lss-einsatzhelfer-stats')?.close() }, b.caption), b.enabled ? '' : ' (deaktiviert)'),
                            el(doc, 'td', { style: 'padding:2px 4px' }, b.target ? `${fmt(b.personnel)} / ${fmt(b.target)}` : fmt(b.personnel)),
                            el(doc, 'td', { style: 'padding:2px 4px' }, fmt(b.vehicles)),
                            el(doc, 'td', { style: 'padding:2px 4px' }, fmt(b.extensions) + (b.building ? ` (+${b.building} im Bau)` : ''))));
                    }
                    details.append(table);
                });
                list.append(details);
            }
            body.append(section('🏢 Alle Gebäude nach Art (aufklappen für die Liste)', list));
        }
        const facts = [];
        if (s.schools.length) facts.push(...s.schools.map(x => `🎓 ${x.caption}: ${fmt(x.count)} mit ${fmt(x.classrooms)} Klassenräumen`));
        if (s.totals.beds) facts.push(`🛏️ Krankenhausbetten: ${fmt(s.totals.beds)}`);
        if (s.totals.cells) facts.push(`🔒 Zellen: ${fmt(s.totals.cells)}`);
        facts.push(`🧱 Erweiterungen fertig: ${fmt(s.totals.extensionsBuilt)}${s.totals.extensionsBuilding ? ` · im Bau: ${fmt(s.totals.extensionsBuilding)}` : ''}`);
        if (s.totals.hiring) facts.push(`📣 Gebäude mit laufender Personalwerbung: ${fmt(s.totals.hiring)}`);
        if (s.totals.small) facts.push(`🏠 Kleinwachen: ${fmt(s.totals.small)}`);
        if (s.totals.disabled) facts.push(`⏸️ Deaktivierte Gebäude: ${fmt(s.totals.disabled)}`);
        if (s.totals.shared) facts.push(`🤝 Für den Verband freigegeben: ${fmt(s.totals.shared)}`);
        if (s.fun.biggest) facts.push(`🏆 Meistes Personal: ${s.fun.biggest.caption} (${fmt(s.fun.biggest.personnel)})`);
        if (s.fun.mostVehicles) facts.push(`🚚 Meiste Fahrzeuge: ${s.fun.mostVehicles.caption} (${fmt(s.fun.mostVehicles.vehicles)})`);
        if (s.stations) facts.push(`📊 Im Schnitt pro Wache: ${fmt(s.fun.avgPersonnel)} Personal, ${s.fun.vehiclesPerStation.toLocaleString('de-DE')} Fahrzeuge`);
        body.append(section('✨ Schulen, Kapazitäten & Rekorde', el(doc, 'ul', { style: 'margin:0;padding-left:18px' }, ...facts.map(f => el(doc, 'li', {}, f)))));
        if (s.vehicles.total) {
            const entries = Object.entries(s.vehicles.status).sort((a, b) => Number(a[0]) - Number(b[0]));
            const max = Math.max(...entries.map(([, n]) => n));
            const color = fms => ({ 1: '#3a9d5d', 2: '#21713b', 3: '#e0a800', 4: '#d9480f', 5: '#c92a2a', 6: '#868e96' })[fms] || '#2f7fb0';
            body.append(section('🚦 Fahrzeuge nach Status (gerade jetzt)', bars(entries.map(([fms, n]) =>
                [`Status ${fms}${FMS_LABELS[fms] ? ` – ${FMS_LABELS[fms]}` : ''}`, n, `${fmt(n)} (${Math.round(n / s.vehicles.total * 100)} %)`, color(fms)]), max)));
        }
        if (s.daily) {
            const max = Math.max(1, ...s.daily.categories.map(c => Math.abs(c.total)));
            body.append(section('💶 Einnahmen & Ausgaben heute nach Bereich', s.daily.categories.length
                ? bars(s.daily.categories.map(c => [c.name, c.total, `${c.total >= 0 ? '+' : ''}${fmt(c.total)}`, c.total >= 0 ? '#21713b' : '#b42318']), max)
                : el(doc, 'p', { style: 'margin:0;color:#526b7b' }, 'Heute noch keine Buchungen.')));
            if (s.daily.top.length) body.append(el(doc, 'p', { style: 'margin:6px 0 0;font-size:12px;color:#526b7b' },
                `Top-Einnahmen: ${s.daily.top.map(r => `${r.desc} (${fmt(r.total)}${r.amount > 1 ? `, ${fmt(r.amount)}×` : ''})`).join(' · ')}`));
        }
    }

    async function openStatistics(doc) {
        const dialog = makeAaoDialog(doc, 'lss-einsatzhelfer-stats', '📊 Statistik');
        dialog.style.width = '760px';
        const body = el(doc, 'div', {}, el(doc, 'p', { style: 'color:#526b7b' }, 'Lade Daten aus dem Spiel …'));
        const reload = el(doc, 'button', { type: 'button', style: 'padding:8px 12px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;font:inherit;cursor:pointer' }, '↻ Aktualisieren');
        const close = el(doc, 'button', { type: 'button', style: 'padding:8px 12px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;font:inherit;cursor:pointer' }, 'Schließen');
        dialog.append(el(doc, 'p', { style: 'margin:0 0 8px;color:#526b7b;font-size:12px' }, 'Nur Anzeige – liest deine Daten aus dem Spiel, ändert nichts.'),
            body, el(doc, 'div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:16px' }, reload, close));
        close.addEventListener('click', () => dialog.close());
        const load = async () => {
            reload.disabled = true;
            try { renderStats(doc, body, await loadStatsData()); }
            catch (error) { body.replaceChildren(el(doc, 'p', { style: 'color:#b42318' }, `Statistik konnte nicht geladen werden: ${error?.message || error}`)); }
            finally { reload.disabled = false; }
        };
        reload.addEventListener('click', load);
        dialog.showModal();
        await load();
    }

    // ---- Menü „Einsatz-AAO“ ----
    const AAO_DIALOG_CSS = 'width:640px;max-width:calc(100vw - 32px);max-height:88vh;overflow:auto;padding:22px;border:1px solid #b9ccd7;' +
        'border-radius:12px;background:#fff;color:#173649;font:14px/1.45 system-ui;box-shadow:0 18px 70px #0005';
    const el = (doc, tag, props = {}, ...children) => {
        const node = doc.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'style') node.style.cssText = v; else if (k in node) node[k] = v; else node.setAttribute(k, v);
        }
        node.append(...children);
        return node;
    };

    function makeAaoDialog(doc, id, title) {
        doc.getElementById(id)?.remove();
        const dialog = el(doc, 'dialog', { id, style: AAO_DIALOG_CSS });
        dialog.append(el(doc, 'h2', { style: 'font-size:20px;margin:0 0 6px' }, title));
        dialog.addEventListener('close', () => dialog.remove());
        doc.body.append(dialog);
        return dialog;
    }

    // Einsatzkatalog fürs Menü: aus dem IndexedDB-Speicher der Einsatzfenster, sonst einmal vom Spiel laden.
    async function loadCatalogForMenu() {
        try {
            const db = await new Promise(resolve => {
                const request = indexedDB.open('lss-einsatzhelfer', 1);
                request.onupgradeneeded = () => {
                    const d = request.result;
                    if (!d.objectStoreNames.contains('missions')) d.createObjectStore('missions', { keyPath: 'key' });
                    if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = request.onblocked = () => resolve(null);
            });
            if (db) {
                const records = await new Promise(resolve => {
                    const request = db.transaction('missions', 'readonly').objectStore('missions').getAll();
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => resolve([]);
                });
                db.close();
                if (records?.length) return records.map(r => r.mission).filter(Boolean);
            }
        } catch { /* weiter mit Download */ }
        const response = await fetch('/einsaetze.json', { credentials: 'same-origin' });
        if (!response.ok) throw Error(`Einsatzkatalog nicht ladbar (HTTP ${response.status}).`);
        return trimMissions(await response.json());
    }

    // Editor für EINE Einsatzart. Leeres Feld = automatisch (wie bisher), Zahl = genau so viele insgesamt, 0 = nie.
    function openAaoEditor(doc, key, mission, onSaved) {
        const storage = doc.defaultView.localStorage;
        let settings = { ...DEFAULT_SETTINGS };
        try { settings = readSettings(storage); } catch { /* Standard */ }
        let auto = { needed: {}, unsupported: [] };
        let autoError = '';
        try { auto = requirementsDetailed(mission, null, settings.minChance, undefined); } catch (error) { autoError = error.message; }
        const custom = readCustomAao(storage)[key]?.counts ?? {};
        const dialog = makeAaoDialog(doc, 'lss-einsatzhelfer-aao-editor', `Eigene AAO: ${mission?.name ?? 'Einsatz'} (${key})`);
        dialog.append(el(doc, 'p', { style: 'margin:0 0 10px;color:#526b7b' },
            'Leer = automatisch wie bisher. Zahl = so viele Fahrzeuge dieser Art insgesamt am Einsatz (vor Ort und unterwegs zählen mit). ',
            '0 = nie schicken. Die rote Meldung „Fehlende Fahrzeuge“ wird weiterhin zusätzlich beachtet.'));
        if (autoError) dialog.append(el(doc, 'p', { style: 'color:#a94442' }, `Automatik für diesen Einsatz: ${autoError}`));
        const requirements = mission?.requirements ?? {};
        const chances = mission?.chances ?? {};
        const table = el(doc, 'table', { style: 'width:100%;border-collapse:collapse' });
        const inputs = new Map();
        const addRow = typeKey => {
            if (inputs.has(typeKey) || !TYPES[typeKey]) return;
            const req = requirements[typeKey];
            const gameInfo = req != null && typeof req !== 'object' ? ` · Spiel: ${req}${chances[typeKey] != null ? ` (${chances[typeKey]} %)` : ''}` : '';
            const input = el(doc, 'input', { type: 'number', min: '0', max: '99', step: '1', placeholder: 'auto',
                value: custom[typeKey] ?? '', style: 'width:70px;padding:4px 6px;border:1px solid #a7bdcc;border-radius:4px' });
            input.dataset.type = typeKey;
            const reset = el(doc, 'button', { type: 'button', title: 'Auf automatisch zurücksetzen', style: 'margin-left:4px;border:0;background:none;cursor:pointer;font-size:15px' }, '↺');
            reset.addEventListener('click', () => { input.value = ''; });
            inputs.set(typeKey, input);
            table.append(el(doc, 'tr', { style: 'border-bottom:1px solid #e3ecf1' },
                el(doc, 'td', { style: 'padding:5px 4px;font-weight:600' }, TYPES[typeKey][0]),
                el(doc, 'td', { style: 'padding:5px 4px;color:#526b7b;font-size:12px' }, `automatisch: ${auto.needed[typeKey] ?? 0}${gameInfo}`),
                el(doc, 'td', { style: 'padding:5px 4px;white-space:nowrap;text-align:right' }, input, reset)));
        };
        const startKeys = [...new Set([...Object.keys(auto.needed), ...Object.keys(requirements), ...Object.keys(custom)])];
        startKeys.filter(k => TYPES[k] && !k.startsWith('missing:')).forEach(addRow);
        dialog.append(table);
        if (auto.unsupported?.length) {
            dialog.append(el(doc, 'p', { style: 'font-size:12px;color:#8a6d3b;margin:8px 0 0' },
                `Vom Helfer nicht abgedeckt (bleibt „manuell“): ${auto.unsupported.join(', ')}`));
        }
        const select = el(doc, 'select', { style: 'padding:5px;border:1px solid #a7bdcc;border-radius:4px;max-width:70%' });
        const fillSelect = () => {
            select.replaceChildren(el(doc, 'option', { value: '' }, 'Weitere Fahrzeugart hinzufügen …'),
                ...Object.entries(TYPES).filter(([k]) => !inputs.has(k) && !k.startsWith('missing:'))
                    .sort((a, b) => a[1][0].localeCompare(b[1][0], 'de'))
                    .map(([k, [label]]) => el(doc, 'option', { value: k }, label)));
        };
        fillSelect();
        select.addEventListener('change', () => {
            if (!select.value) return;
            const typeKey = select.value;
            addRow(typeKey);
            fillSelect();
            inputs.get(typeKey)?.focus();
        });
        dialog.append(el(doc, 'div', { style: 'margin-top:10px' }, select));
        const message = el(doc, 'div', { style: 'margin-top:8px;min-height:1.4em;color:#21713b' });
        const save = el(doc, 'button', { type: 'button', style: 'padding:7px 14px;border:1px solid #21713b;border-radius:6px;background:#21713b;color:#fff;cursor:pointer' }, 'Speichern');
        const clear = el(doc, 'button', { type: 'button', style: 'padding:7px 14px;margin-left:8px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;cursor:pointer' }, 'Alles auf automatisch');
        const close = el(doc, 'button', { type: 'button', style: 'padding:7px 14px;margin-left:8px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;cursor:pointer' }, 'Schließen');
        save.addEventListener('click', () => {
            const counts = {};
            for (const [typeKey, input] of inputs) {
                if (input.value.trim() === '') continue;
                const n = Number(input.value);
                if (!Number.isInteger(n) || n < 0 || n > 99) { message.style.color = '#a94442'; message.textContent = `Ungültige Anzahl bei ${TYPES[typeKey][0]} (0–99 oder leer).`; input.focus(); return; }
                counts[typeKey] = n;
            }
            const saved = writeCustomAao(storage, key, { name: mission?.name ?? '', counts });
            message.style.color = '#21713b';
            message.textContent = saved ? `Gespeichert: ${Object.entries(saved.counts).map(([k, n]) => `${n} × ${TYPES[k][0]}`).join(', ')}` : 'Keine Änderungen – dieser Einsatz läuft komplett automatisch.';
            onSaved?.(saved);
        });
        clear.addEventListener('click', () => {
            for (const input of inputs.values()) input.value = '';
            writeCustomAao(storage, key, null);
            message.style.color = '#21713b';
            message.textContent = 'Zurückgesetzt – dieser Einsatz läuft wieder komplett automatisch.';
            onSaved?.(null);
        });
        close.addEventListener('click', () => dialog.close());
        dialog.append(message, el(doc, 'div', { style: 'margin-top:12px' }, save, clear, close));
        dialog.showModal();
        return dialog;
    }

    // Übersicht aller Einsatzarten mit Suche; angepasste Einsätze sind markiert.
    async function openAaoManager(doc) {
        const storage = doc.defaultView.localStorage;
        const dialog = makeAaoDialog(doc, 'lss-einsatzhelfer-aao-manager', 'Einsatz-AAO verwalten');
        dialog.append(el(doc, 'p', { style: 'margin:0 0 10px;color:#526b7b' },
            'Einsatz suchen und anklicken, um festzulegen, welche Fahrzeuge der Helfer schickt. Nicht angepasste Einsätze laufen automatisch wie bisher.'));
        const search = el(doc, 'input', { type: 'search', placeholder: 'Einsatzname oder Nummer …', style: 'width:100%;padding:8px;border:1px solid #a7bdcc;border-radius:6px;box-sizing:border-box' });
        const onlyCustom = el(doc, 'input', { type: 'checkbox' });
        const list = el(doc, 'div', { style: 'margin-top:10px' }, 'Einsatzkatalog wird geladen …');
        const close = el(doc, 'button', { type: 'button', style: 'margin-top:12px;padding:7px 14px;border:1px solid #a7bdcc;border-radius:6px;background:#f4f8fa;color:#173649;cursor:pointer' }, 'Schließen');
        close.addEventListener('click', () => dialog.close());
        dialog.append(search, el(doc, 'label', { style: 'display:block;margin-top:6px' }, onlyCustom, ' nur angepasste Einsätze'), list, close);
        dialog.showModal();
        let catalog = [];
        try { catalog = await loadCatalogForMenu(); } catch (error) { list.textContent = error.message; return; }
        const render = () => {
            const custom = readCustomAao(storage);
            const query = search.value.trim().toLocaleLowerCase('de-DE');
            const hits = catalog.filter(m => m?.id != null && (!onlyCustom.checked || custom[String(m.id)]) &&
                (!query || String(m.id).toLowerCase() === query || String(m.id).startsWith(`${query}-`) || String(m.name ?? '').toLocaleLowerCase('de-DE').includes(query)))
                .sort((a, b) => Number(!custom[String(a.id)]) - Number(!custom[String(b.id)]) || String(a.name).localeCompare(String(b.name), 'de'));
            const shown = hits.slice(0, 60);
            list.replaceChildren(el(doc, 'div', { style: 'font-size:12px;color:#526b7b;margin-bottom:4px' },
                `${hits.length} Einsätze${hits.length > shown.length ? ` (erste ${shown.length} angezeigt – Suche verfeinern)` : ''} · ${Object.keys(custom).length} angepasst`),
                ...shown.map(m => {
                    const key = String(m.id);
                    const entry = custom[key];
                    const row = el(doc, 'button', { type: 'button', style: 'display:block;width:100%;text-align:left;padding:6px 8px;margin:2px 0;border:1px solid ' +
                        (entry ? '#5cb85c;background:#eaf7e4' : '#e3ecf1;background:#fff') + ';border-radius:5px;color:#173649;cursor:pointer' },
                        el(doc, 'strong', {}, String(m.name ?? key)), ` (${key})`,
                        entry ? el(doc, 'span', { style: 'display:block;font-size:12px;color:#2b542c' },
                            `✎ ${Object.entries(entry.counts).map(([k, n]) => `${n} × ${TYPES[k][0]}`).join(', ')}`) : '');
                    row.addEventListener('click', () => openAaoEditor(doc, key, m, () => render()));
                    return row;
                }));
        };
        search.addEventListener('input', render);
        onlyCustom.addEventListener('change', render);
        render();
        search.focus();
    }

    // ---- Sprechwünsche (Status 5) ----
    // Funkbereich der Hauptseite: #radio_messages_important > li.radio_message_vehicle_<id> mit span.building_list_fms_5
    // (Aufbau wie im S5-Färber von jxn-30). Der Fahrzeuglink darin öffnet im Spiel das Fahrzeugfenster mit der Zielauswahl.
    const SPEECH_KEY = 'lss-einsatzhelfer.speech.current';

    const RADIO_STATE = '__lssEinsatzhelferRadio';
    const RADIO_EVENT = 'lss-einsatzhelfer-radio';
    const PRISONER_TEXT = /gefangen|häftling|haeftling|zelle/i;
    const POLICE_NAME = /FuStW|GefKw|GruKw|leBefKw|DGL|Polizei|FüKW|Zivil|Kripo|Krad/i;

    // Live-Status aller eigenen Fahrzeuge aus den Funkmeldungen des Spiels (radioMessage). Erkennt Status 5 auch
    // dann, wenn die Funkliste ihn anders darstellt (z. B. Gefangenentransport).
    function installRadioHook() {
        if (window[RADIO_STATE]) return window[RADIO_STATE];
        const state = new Map();
        window[RADIO_STATE] = state;
        const note = radio => {
            if (!radio || radio.type && radio.type !== 'vehicle_fms') return;
            if (radio.user_id != null && window.user_id != null && String(radio.user_id) !== String(window.user_id)) return;
            const id = radio.id != null ? String(radio.id) : null;
            const fms = Number(radio.fms_real ?? radio.fms);
            if (!id || !Number.isFinite(fms)) return;
            state.set(id, { fms, caption: String(radio.caption ?? ''), text: `${radio.fms_text ?? ''} ${radio.additionalText ?? ''}` });
        };
        const original = window.radioMessage;
        if (typeof original === 'function') {
            window.radioMessage = function (...args) {
                const result = original.apply(this, args);
                try { note(args[0]); window.dispatchEvent(new Event(RADIO_EVENT)); } catch { /* Funk geht trotzdem */ }
                return result;
            };
        }
        // Meldungen, die schon beim Laden der Seite im HTML standen.
        try {
            const scripts = [...document.scripts].map(s => s.textContent).join('\n');
            for (const match of scripts.match(/(?<=radioMessage\()\{.*?\}(?=\);)/gu) ?? []) {
                try { note(JSON.parse(match)); } catch { /* kein JSON */ }
            }
        } catch { /* egal */ }
        return state;
    }

    function readSpeechRequests(doc) {
        const result = [];
        const seen = new Set();
        let radio = null;
        try { radio = doc?.defaultView?.[RADIO_STATE] ?? null; } catch { /* fremdes Fenster */ }
        const isPrisoner = (text, name) => PRISONER_TEXT.test(text) || POLICE_NAME.test(name);
        for (const li of doc?.querySelectorAll('#radio_messages_important > li') ?? []) {
            const link = li.querySelector('a[href^="/vehicles/"]');
            const id = li.className.match(/radio_message_vehicle_(\d+)/)?.[1] ?? link?.getAttribute('href').match(/^\/vehicles\/(\d+)/)?.[1];
            if (!id || seen.has(id)) continue;
            const text = li.textContent;
            const fmsSpan = li.querySelector('[class*="building_list_fms_"]');
            const fms = Number(fmsSpan?.className.match(/building_list_fms_(\d+)/)?.[1]);
            // Status-5-Symbol; ohne Statussymbol reicht der Text (Sprechwunsch, Gefangene).
            let isS5 = fms === 5 || (!fmsSpan && (/Sprechwunsch/i.test(text) || PRISONER_TEXT.test(text)));
            const live = radio?.get(id);
            if (live) isS5 = live.fms === 5; // Live-Status ist aktueller als die Liste.
            if (!isS5) continue;
            seen.add(id);
            const name = link?.textContent.trim() || live?.caption || `Fahrzeug ${id}`;
            result.push({ id, li, link, name, prisoner: isPrisoner(`${text} ${live?.text ?? ''}`, name) });
        }
        // Status 5 laut Funkmeldung, aber nicht (oder anders) in der Liste – z. B. Gefangenentransport.
        for (const [id, live] of radio ?? []) {
            if (live.fms !== 5 || seen.has(id)) continue;
            seen.add(id);
            const link = doc.querySelector(`a[href="/vehicles/${id}"]`);
            const name = live.caption || link?.textContent.trim() || `Fahrzeug ${id}`;
            result.push({ id, li: null, link, name, prisoner: isPrisoner(live.text, name) });
        }
        return result;
    }

    const speechStore = () => { try { return window.top.sessionStorage; } catch { return window.sessionStorage; } };

    // Öffnet das Fahrzeugfenster genau so, als hätte man im Funk auf das Fahrzeug geklickt.
    function openSpeechRequest(request) {
        try { speechStore().setItem(SPEECH_KEY, request.id); } catch { /* ohne Merker: kein Auto-Weiter */ }
        if (request.link) { request.link.click(); return true; }
        const open = window.lightboxOpen;
        if (typeof open === 'function') { open(`/vehicles/${request.id}`); return true; }
        return false;
    }

    function mountSpeechButton() {
        const button = document.createElement('button');
        button.id = 'lss-einsatzhelfer-speech';
        button.type = 'button';
        button.title = 'Öffnet das Fahrzeug mit dem obersten Sprechwunsch (auch Gefangenentransporte) – dort selbst das Ziel auswählen.';
        button.style.cssText = 'position:fixed;right:18px;bottom:66px;z-index:1040;padding:9px 14px;border:1px solid #a94442;border-radius:8px;background:#d9534f;color:white;font:600 14px system-ui;box-shadow:0 3px 12px #0003;cursor:pointer;display:none';
        document.body.append(button);
        const hotkeys = () => { try { return readSettings(window.localStorage).hotkeys; } catch { return true; } };
        installRadioHook();
        const update = () => {
            const requests = readSpeechRequests(document);
            const count = requests.length;
            const prisoners = requests.filter(r => r.prisoner).length;
            button.style.display = count ? '' : 'none';
            const text = `🗣 Sprechwunsch: ${count}${prisoners ? ` (🚓 ${prisoners} Gefangene)` : ''}${hotkeys() ? ' (Alt+S)' : ''}`;
            if (button.textContent !== text) button.textContent = text;
        };
        window.addEventListener(RADIO_EVENT, () => requestAnimationFrame(update));
        const openNext = () => {
            const [first] = readSpeechRequests(document);
            if (first) openSpeechRequest(first);
        };
        button.addEventListener('click', openNext);
        document.addEventListener('keydown', event => {
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.code !== 'KeyS') return;
            const el = event.target;
            if (el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName || ''))) return;
            if (!hotkeys()) return;
            event.preventDefault();
            openNext();
        }, true);
        let scheduled = false;
        new MutationObserver(() => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => { scheduled = false; update(); });
        }).observe(document.getElementById('radio_messages_important')?.parentElement ?? document.body, { childList: true, subtree: true });
        update();
    }

    // Fahrzeugfenster (im Spielfenster der Hauptseite): Hinweis, Überspringen und nach erledigter Zielauswahl
    // automatisch zum nächsten Sprechwunsch. Das Ziel wählt immer der Spieler selbst.
    function mountVehicleSpeechBar() {
        let parentDoc = null;
        try { if (window.parent !== window) parentDoc = window.parent.document; } catch { /* fremdes Fenster */ }
        if (!parentDoc) return;
        let settings = { ...DEFAULT_SETTINGS };
        try { settings = readSettings(window.localStorage); } catch { /* Standardwerte */ }
        if (!settings.speechHelper) return;
        const currentId = location.pathname.match(/\d+/)[0];
        // Vor dem Einfügen des eigenen Balkens lesen (dessen Text enthält selbst „Zelle“).
        const pageMentionsPrisoner = PRISONER_TEXT.test(document.body.textContent);
        let tracked = null;
        try { tracked = speechStore().getItem(SPEECH_KEY); } catch { /* keiner */ }
        const bar = document.createElement('div');
        bar.id = 'lss-einsatzhelfer-speechbar';
        bar.style.cssText = 'margin:8px 0;padding:8px 12px;border-radius:6px;border:2px solid #d9534f;background:#fdecea;color:#7a1010;font-weight:bold';
        const text = document.createElement('span');
        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'btn btn-danger btn-xs';
        next.style.marginLeft = '10px';
        bar.append(text, next);
        let autoTimer = null;
        let done = false;

        const nextRequest = () => {
            const list = readSpeechRequests(parentDoc).filter(r => r.id !== currentId);
            const all = readSpeechRequests(parentDoc);
            const index = all.findIndex(r => r.id === currentId);
            // Reihenfolge wie im Funk; beim Überspringen den nach dem aktuellen nehmen.
            return (index >= 0 ? [...all.slice(index + 1), ...all.slice(0, index)] : list)[0] ?? null;
        };
        const goNext = () => {
            const request = nextRequest();
            if (!request) return;
            try { speechStore().setItem(SPEECH_KEY, request.id); } catch { /* egal */ }
            location.href = `/vehicles/${encodeURIComponent(request.id)}`;
        };
        next.addEventListener('click', goNext);

        const update = () => {
            if (done) return;
            const all = readSpeechRequests(parentDoc);
            const current = all.find(r => r.id === currentId);
            const isOpen = !!current;
            const others = all.filter(r => r.id !== currentId).length;
            const hk = settings.hotkeys ? ' (Alt+S)' : '';
            if (!isOpen && !others) {
                if (tracked === currentId) { text.textContent = '✓ Sprechwunsch erledigt – keine weiteren offen.'; next.style.display = 'none'; }
                else { bar.remove(); return; }
            } else if (isOpen) {
                const prisoner = current.prisoner || pageMentionsPrisoner;
                text.textContent = prisoner
                    ? `🚓 Gefangenentransport: Zelle/Ziel unten selbst auswählen.${others ? ` Noch ${others} weitere offen.` : ''}`
                    : `🗣 Sprechwunsch: Ziel unten selbst auswählen.${others ? ` Noch ${others} weitere offen.` : ''}`;
                next.textContent = `Überspringen → nächster${hk}`;
                next.style.display = others ? '' : 'none';
            } else if (tracked === currentId && settings.speechAutoNext) {
                // Eben bearbeiteter Sprechwunsch ist aus dem Funk verschwunden → erledigt, weiter zum nächsten.
                text.textContent = `✓ Sprechwunsch erledigt. Öffne nächsten (${others} offen) …`;
                next.textContent = `Jetzt${hk}`;
                next.style.display = '';
                if (!autoTimer) autoTimer = setTimeout(() => { done = true; goNext(); }, 800);
            } else {
                text.textContent = `🗣 Noch ${others} ${others === 1 ? 'Sprechwunsch' : 'Sprechwünsche'} offen.`;
                next.textContent = `Nächster Sprechwunsch${hk}`;
                next.style.display = '';
            }
            if (!bar.isConnected) (document.querySelector('h1')?.parentElement ?? document.body).prepend(bar);
        };

        document.addEventListener('keydown', event => {
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.code !== 'KeyS') return;
            const el = event.target;
            if (el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName || ''))) return;
            if (!settings.hotkeys || !bar.isConnected) return;
            event.preventDefault();
            goNext();
        }, true);
        // Der Funk der Hauptseite aktualisiert sich live (z. B. Sprechwunsch erledigt) → Anzeige nachziehen.
        const radio = parentDoc.getElementById('radio_messages_important');
        if (radio) {
            const observer = new MutationObserver(update);
            observer.observe(radio, { childList: true, subtree: true });
            window.addEventListener('pagehide', () => observer.disconnect());
        }
        // Live-Funkmeldungen der Hauptseite (Statuswechsel ohne Änderung an der Liste).
        try {
            const parentWin = window.parent;
            const onRadio = () => update();
            parentWin.addEventListener(RADIO_EVENT, onRadio);
            window.addEventListener('pagehide', () => parentWin.removeEventListener(RADIO_EVENT, onRadio));
        } catch { /* fremdes Fenster */ }
        update();
    }

    // Kurzfassung des Ergebnisses aus dem Hintergrund-Einsatzfenster für die Einsatzliste.
    function summarizeBackgroundResult(result) {
        const base = summarizeDispatchResult(result);
        const kinds = Array.isArray(result?.eventItems) ? result.eventItems : [];
        if (!kinds.length) return base;
        const items = kinds.map(kind => `${eventKindInfo(kind).emoji} ${eventKindInfo(kind).item}`).join(', ');
        return { ...base, event: kinds[0], short: `${items} im Einsatz – öffnen und einsammeln! · ${base.short}` };
    }

    function summarizeDispatchResult(result) {
        const text = String(result?.text ?? '');
        const manual = /Manuell prüfen/.test(text) ? ' · Rest manuell prüfen' : '';
        const sent = text.match(/(Teilalarmierung|Alarmierung) ausgelöst: (\d+) sofort, (\d+) zur Weiteralarmierung/);
        if (result?.submitted && sent) {
            const queued = Number(sent[3]) ? `, ${sent[3]} vorgemerkt` : '';
            return { ok: true, short: `✓ ${sent[1] === 'Teilalarmierung' ? 'Teilweise alarmiert' : 'Alarmiert'}: ${sent[2]} Fzg.${queued}${manual}` };
        }
        if (result?.submitted && /Vermutlich alarmiert/.test(text)) return { ok: false, short: '⚠ Vermutlich alarmiert – bitte im Einsatz prüfen' };
        if (result?.submitted) return { ok: true, short: `✓ Alarmiert${manual}` };
        if (/bereits abgedeckt/.test(text)) return { ok: true, short: `✓ Bedarf schon abgedeckt${manual}` };
        if (/kein Fahrzeugbedarf übrig|Keine Anforderung, die der Helfer/.test(text)) return { ok: true, short: `– Nichts zu alarmieren${manual}` };
        if (/Keine weiteren passenden Fahrzeuge/.test(text)) return { ok: false, short: `⚠ Keine passenden Fahrzeuge frei${manual}` };
        const first = text.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('⏱')) || 'Unbekanntes Ergebnis';
        return { ok: false, short: `⚠ ${first.length > 90 ? `${first.slice(0, 87)}…` : first}` };
    }

    // Knopf „⚡ Helfer“ in der Einsatzliste der Hauptseite: lädt das Einsatzfenster unsichtbar und alarmiert dort
    // mit denselben Prüfungen wie im normalen Fenster. Jeder Einsatz nur auf eigenen Klick; Aufträge laufen
    // strikt nacheinander, damit zwei Einsätze nie dasselbe freie Fahrzeug bekommen.
    function mountMissionListButtons() {
        const queue = [];
        const states = new Map(); // missionId → { state: 'queued'|'running'|'done', ok, short, text }
        let running = false;

        const entryOf = id => document.querySelector(`#mission_${CSS.escape(id)}`) ??
            document.querySelector(`.missionSideBarEntry[mission_id="${CSS.escape(id)}"]`);

        function render(entry) {
            const id = entry.getAttribute('mission_id') || entry.id.match(/\d+$/)?.[0];
            const alarm = entry.querySelector('a[id^="alarm_button_"]');
            if (!id || !alarm) return;
            let button = entry.querySelector('.lss-eh-quick');
            if (!button) {
                button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-success btn-xs lss-eh-quick';
                button.style.marginRight = '4px';
                button.title = 'Einsatzhelfer: Bedarf im Hintergrund alarmieren, ohne das Einsatzfenster zu öffnen';
                button.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopPropagation();
                    enqueue(id);
                });
                alarm.before(button);
            }
            const state = states.get(id);
            button.disabled = state?.state === 'queued' || state?.state === 'running';
            button.textContent = state?.state === 'running' ? '⏳ läuft' : state?.state === 'queued' ? '⏳ wartet' : '⚡ Helfer';
            let info = entry.querySelector('.lss-eh-result');
            if (!state) { info?.remove(); return; }
            if (!info) {
                info = document.createElement('div');
                info.className = 'lss-eh-result';
                info.style.cssText = 'font-size:12px;padding:2px 8px;margin:2px 0;border-radius:3px;cursor:help';
                entry.append(info);
            }
            const eventColors = state.event ? eventKindInfo(state.event).colors : null;
            const colors = state.state !== 'done' ? ['#eef6fa', '#173649'] : eventColors ? [eventColors[0], eventColors[2]]
                : state.ok ? ['#dff0d8', '#2b542c'] : ['#fcf8e3', '#8a6d3b'];
            info.style.background = colors[0];
            info.style.color = colors[1];
            info.style.border = eventColors && state.state === 'done' ? `2px solid ${eventColors[1]}` : '';
            info.style.fontWeight = state.event ? 'bold' : '';
            info.textContent = state.state === 'queued' ? `Einsatzhelfer: wartet (${queue.indexOf(id) + 1}. in der Reihe) …`
                : state.state === 'running' ? 'Einsatzhelfer: lädt Einsatz und alarmiert im Hintergrund …'
                : `Einsatzhelfer: ${state.short}`;
            info.title = state.text || '';
        }

        const renderId = id => { const entry = entryOf(id); if (entry) render(entry); };
        const renderAll = () => document.querySelectorAll('.missionSideBarEntry').forEach(render);

        function enqueue(id) {
            const state = states.get(id)?.state;
            if (state === 'queued' || state === 'running') return;
            queue.push(id);
            states.set(id, { state: 'queued' });
            queue.forEach(renderId);
            pump();
        }

        function runInFrame(id) {
            return new Promise(resolve => {
                const frame = document.createElement('iframe');
                frame.dataset.lssEinsatzhelferAuto = 'pending';
                frame.setAttribute('aria-hidden', 'true');
                frame.tabIndex = -1;
                // Nicht display:none – sonst gelten die Knöpfe im Fenster als unsichtbar und werden nicht geklickt.
                frame.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:900px;opacity:0;pointer-events:none;border:0';
                let loads = 0;
                let result = null;
                let timer = null;
                const finish = value => {
                    clearTimeout(timer);
                    window.removeEventListener('message', onMessage);
                    // Kurz warten, damit das Spiel die Antwortseite fertig verarbeitet, dann aufräumen.
                    setTimeout(() => frame.remove(), 500);
                    resolve(value);
                };
                const arm = (ms, fallback) => { clearTimeout(timer); timer = setTimeout(() => finish(fallback), ms); };
                const onMessage = event => {
                    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
                    if (event.data?.type !== 'lss-einsatzhelfer:result') return;
                    result = event.data;
                    // Nach dem Absenden auf die Antwort des Spiels warten (Seitenwechsel im Fenster), sonst sofort fertig.
                    if (!result.submitted || loads >= 2) finish(result);
                    else arm(15000, { ...result, text: `${result.text}\n\nHinweis: Keine Antwort des Spiels innerhalb von 15 s erkannt – bitte im Einsatz prüfen.` });
                };
                window.addEventListener('message', onMessage);
                frame.addEventListener('load', () => {
                    loads++;
                    if (result?.submitted) { finish(result); return; }
                    if (loads >= 2 && !result) {
                        // Fenster hat ohne Rückmeldung die Seite gewechselt – passiert praktisch nur durch Absenden.
                        finish({ submitted: true, text: 'Das Einsatzfenster hat nach dem Alarmieren die Seite gewechselt, ohne Bericht. Vermutlich alarmiert – bitte im Einsatz prüfen.' });
                        return;
                    }
                    if (loads === 1) {
                        let path = '';
                        let isMission = false;
                        try {
                            path = frame.contentWindow.location.pathname;
                            isMission = !!frame.contentDocument.querySelector('#missionH1, #mission_help');
                        } catch { /* fremde Seite */ }
                        if (!new RegExp(`^/missions/${id}/?$`).test(path) || !isMission) {
                            finish({ submitted: false, text: 'Einsatz konnte nicht geöffnet werden (beendet oder nicht mehr verfügbar).' });
                            return;
                        }
                        arm(30000, { submitted: false, text: 'Zeitüberschreitung: Der Helfer hat im Einsatzfenster nicht geantwortet.' });
                    }
                });
                arm(45000, { submitted: false, text: 'Zeitüberschreitung beim Laden des Einsatzfensters.' });
                frame.src = `/missions/${encodeURIComponent(id)}`;
                document.body.append(frame);
            });
        }

        async function pump() {
            if (running) return;
            running = true;
            try {
                while (queue.length) {
                    const id = queue[0];
                    states.set(id, { state: 'running' });
                    queue.forEach(renderId);
                    const result = await runInFrame(id);
                    queue.shift();
                    states.set(id, { state: 'done', ...summarizeBackgroundResult(result), text: result.text });
                    renderId(id);
                    queue.forEach(renderId);
                }
            } finally {
                running = false;
            }
        }

        let scheduled = false;
        const schedule = () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => { scheduled = false; renderAll(); });
        };
        renderAll();
        // Das Spiel baut Listeneinträge laufend neu; Knopf und Ergebnis werden dann wieder ergänzt.
        new MutationObserver(mutations => {
            if (mutations.some(m => !(m.target instanceof Element && m.target.closest('.lss-eh-result, .lss-eh-quick')))) schedule();
        }).observe(document.getElementById('missions-panel-body') ?? document.body, { childList: true, subtree: true });
    }

    // Nur für lokale Logiktests; im Browser wird nichts global veröffentlicht.
    if (typeof window === 'undefined') {
        module.exports = { readLssmMission, hasUnloadedCandidate, cargoApplied, cargoLabel, confirmCargo, requirements, requirementsDetailed, plan,
            readTimedCache, writeTimedCache, trimMissions, trimVehicles, waitForAjax, hasBusyCandidate, openCargoRoles, cargoFallback, parseMissingVehicles, MISSING_LABELS, TRAILERS, classifyEventSignature, summarizeBackgroundResult, resolveEventKind, seasonEventKind, easterSunday, EVENT_KINDS, readSpeechRequests, readCustomAao, writeCustomAao, applyCustomAao, normalizeAaoEntry, AAO_KEY, computeStats, parseDailyCredits, summarizeDaily, creditNumber, isBadgeSignature, eventFingerprint, readEventIgnore, addEventIgnore, missionKey, TYPES, includeChance, checkboxId, vehicleState, scanVehicles, dispatchMode, accountProgress, belowThreshold, FIRE_THRESHOLDS, normalizeSettings, readSettings, writeSettings, resolvePatientCount, readMissionCache, waitForDOM };
        return;
    }
    if (location.pathname === '/' && window.top === window) {
        mountSettings();
        let mainSettings = { ...DEFAULT_SETTINGS };
        try { mainSettings = readSettings(window.localStorage); } catch { /* Standard: an. */ }
        if (mainSettings.listButtons) mountMissionListButtons();
        if (mainSettings.speechHelper) mountSpeechButton();
        return;
    }
    if (/^\/vehicles\/\d+\/?$/.test(location.pathname)) {
        mountVehicleSpeechBar();
        return;
    }
    if (!/^\/missions\/\d+\/?$/.test(location.pathname)) return;
    // Hintergrund-Einsatzfenster aus der Einsatzliste der Hauptseite: genau EINMAL automatisch alarmieren
    // (der Auftrag wird beim Lesen verbraucht, die Folgeseite nach dem Absenden alarmiert also nicht erneut).
    const backgroundFrame = (() => {
        try {
            const frame = window.frameElement;
            const mode = frame?.dataset?.lssEinsatzhelferAuto;
            if (!mode) return null;
            if (mode === 'pending') frame.dataset.lssEinsatzhelferAuto = 'used';
            return { autoRun: mode === 'pending' };
        } catch { return null; }
    })();
    const scriptStart = performance.now();
    let busy = false;
    let submitted = false;
    let pendingSend = false;
    let autoChecked = false;
    const storage = name => { try { return window[name] || null; } catch { return null; } };
    let panel;
    let status;
    let preview;
    let dispatch;
    let dispatchNext;
    let activeSettings = { ...DEFAULT_SETTINGS };
    const currentMissionId = location.pathname.match(/\d+/)[0];
    const scanOptions = (allowQueued = activeSettings.queued) => ({ allowQueued, missionId: currentMissionId });
    const $all = selector => [...document.querySelectorAll(selector)];
    const checkboxes = () => $all('input.vehicle_checkbox[type="checkbox"], input[name="vehicle_ids[]"][type="checkbox"], input[id^="vehicle_checkbox_"][type="checkbox"]');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const say = text => { status.textContent = text; };

    // Liest die rote Box „Fehlende Fahrzeuge“ (#missing_text). Das Spiel gliedert sie in Abschnitte mit
    // data-requirement-type (vehicles/personnel/other); der fett gedruckte Teil ist nur die Überschrift.
    // Fahrzeuge auf der Anfahrt sind darin NICHT abgezogen (LSSM rechnet sie ebenfalls separat dazu).
    function readMissingBox() {
        const box = document.getElementById('missing_text') ?? document.querySelector('.alert-missing-vehicles');
        if (!box || !box.textContent.trim()) return null;
        const section = type => {
            const el = box.querySelector(`[data-requirement-type="${type}"]`);
            if (!el) return null;
            const heading = el.querySelector('b')?.textContent ?? '';
            const text = el.textContent.replace(heading, '').replace(/\s+/g, ' ').trim();
            return text || null;
        };
        let vehicles = section('vehicles');
        if (vehicles == null) {
            // Ältere/abweichende Darstellung ohne Abschnitte.
            const match = box.textContent.replace(/\s+/g, ' ').match(/Fehlende Fahrzeuge:\s*(.*?)(?=\s*(?:Fehlendes Personal|Benötigt|Wir benötigen|$))/i);
            vehicles = match?.[1]?.trim() || null;
        }
        const result = { vehicles, personnel: section('personnel'), other: section('other') };
        return Object.values(result).some(Boolean) ? result : null;
    }
    // Schnappschuss beim Start: LSSM („Erweiterte fehlende Fahrzeuge“) kann die Box später durch eine Tabelle ersetzen.
    const missingSnapshot = (() => { try { return readMissingBox(); } catch { return null; } })();

    function sceneVehicleTypes(own) {
        return $all('#mission_vehicle_at_mission tr[id^="vehicle_row"]').map(row => {
            const id = String(row.id.match(/\d+$/)?.[0] || '');
            return rowType(row, own, id);
        }).filter(Number.isInteger);
    }

    // Bauen aus der roten Meldung zusätzlichen Bedarf: Gesamtbedarf = schon vor Ort + laut Meldung fehlend.
    // plan() rechnet Fahrzeuge auf Anfahrt und vorgemerkte dagegen; nachalarmiert wird nur der Rest.
    function applyMissingBox(needed, unsupported, own) {
        let box = null;
        try { box = readMissingBox(); } catch { /* Snapshot nutzen. */ }
        box ??= missingSnapshot;
        if (!box) return '';
        const notes = [];
        if (box.vehicles) {
            const parsed = parseMissingVehicles(box.vehicles);
            const scene = sceneVehicleTypes(own);
            for (const item of parsed.items) {
                const key = `missing:${item.label}`;
                TYPES[key] = [`${item.label} (laut Meldung)`, item.types, item.types.filter(type => !TRAILERS.includes(type) || isTowable(type))];
                const here = scene.filter(type => item.types.includes(type)).length;
                needed[key] = Math.max(needed[key] || 0, here + item.count);
            }
            for (const rest of parsed.rest) unsupported.push(`laut roter Meldung: ${rest}`);
            notes.push(`Rote Meldung berücksichtigt: ${box.vehicles}`);
        }
        if (box.personnel) unsupported.push(`laut roter Meldung (Personal): ${box.personnel}`);
        if (box.other) unsupported.push(`laut roter Meldung: ${box.other}`);
        return notes.join('\n');
    }

    function currentPatientCount(mission) {
        // Eingeklappte Patienten bleiben im DOM und werden mitgezählt.
        const rows = [...document.querySelectorAll('.mission_patient')];
        const ids = new Set(rows.map((row, index) => row.id || `row-${index}`));
        let reported = null;
        for (const host of [window, window.parent]) {
            try {
                const data = host.missions_data?.get?.(Number(currentMissionId)) ?? host.missions_data?.get?.(currentMissionId);
                const raw = data?.patients_count;
                if (raw != null && raw !== '') { reported = Number(raw); break; }
            } catch { /* Hauptfenster nicht zugänglich: Patientenliste verwenden. */ }
        }
        const possible = mission.additional?.patient_at_end_of_mission === true || Number(mission.additional?.possible_patient || 0) > 0 ||
            Number(mission.chances?.nef || 0) > 0 || Number(mission.chances?.helicopter || 0) > 0;
        return resolvePatientCount(ids.size, reported, possible);
    }

    function ownMission() {
        // Im Einsatz-Iframe: Besitzer aus dem Spiel-Marker der Hauptseite abgleichen.
        for (const host of [window, window.parent]) {
            try {
                const user = host.user_id;
                const marker = host.mission_markers_per_id?.get?.(Number(currentMissionId)) ??
                    host.mission_markers_per_id?.get?.(currentMissionId) ??
                    host.mission_markers?.find?.(m => String(m.mission_id) === currentMissionId);
                if (user != null && marker?.user_id != null) return String(user) === String(marker.user_id);
            } catch { /* Kein Zugriff auf Hauptfenster: keine automatische Reduktion. */ }
        }
        return null;
    }

    // Zählt laufende Anfragen der Spielseite (XHR und fetch, unabhängig von jQuery), damit Nachlade-Wartezeiten
    // enden, sobald das Spiel geantwortet hat. Die eigenen API-Abrufe laufen am Zähler vorbei (nativeFetch).
    const nativeFetch = window.fetch.bind(window);
    const net = { active: 0, started: 0 };
    (function trackPageRequests() {
        try {
            const proto = window.XMLHttpRequest?.prototype;
            if (proto && !Object.hasOwn(proto, '__lssEinsatzhelfer')) {
                const send = proto.send;
                proto.send = function (...args) {
                    let open = true;
                    const end = () => { if (open) { open = false; net.active = Math.max(0, net.active - 1); } };
                    net.active++; net.started++;
                    this.addEventListener('loadend', end);
                    try { return send.apply(this, args); } catch (error) { end(); throw error; }
                };
                Object.defineProperty(proto, '__lssEinsatzhelfer', { value: true });
            }
            const pageFetch = window.fetch;
            if (pageFetch && !pageFetch.__lssEinsatzhelfer) {
                const tracked = function (...args) {
                    net.active++; net.started++;
                    let result;
                    try { result = pageFetch.apply(this, args); } catch (error) { net.active = Math.max(0, net.active - 1); throw error; }
                    return Promise.resolve(result).finally(() => { net.active = Math.max(0, net.active - 1); });
                };
                tracked.__lssEinsatzhelfer = true;
                window.fetch = tracked;
            }
        } catch { /* Ohne Zähler bleibt es beim Warten bis Treffer/Timeout. */ }
    })();
    const pageActivity = {
        get active() { return Math.max(net.active, Number(window.jQuery?.active) || 0); },
        get started() { return net.started; },
    };

    async function getJSON(path) {
        const response = await nativeFetch(path, { credentials: 'same-origin', signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw Error(`Abruf fehlgeschlagen (${response.status}): ${path}`);
        const result = await response.json();
        if (!Array.isArray(result)) throw Error(`Unerwartete Daten: ${path}. Anmeldung prüfen.`);
        return result;
    }

    function readLssmMission(doc, key, missionId) {
        // Read-only adapter for the Vue 2 missionHelper component in LSSM V4.
        // Never read displayed maximum requirements or possible patients as live counts.
        try {
            const queue = [...doc.querySelectorAll('[id*="missionHelper"]')].map(node => node.__vue__).filter(Boolean);
            const seen = new Set();
            for (let count = 0; queue.length && count < 80; count++) {
                const vm = queue.shift();
                if (!vm || seen.has(vm)) continue;
                seen.add(vm);
                if (vm.$options?.name === 'lssmv4-missionHelper' && String(vm.missionId) === String(missionId) &&
                    vm.isReloading === false && !vm.maxState && !vm.isDiyMission) {
                    const specs = vm.missionSpecs;
                    if (!specs || String(specs.id) !== String(key) || typeof specs.name !== 'string' ||
                        !specs.requirements || typeof specs.requirements !== 'object' || Array.isArray(specs.requirements) ||
                        !specs.additional || !specs.chances) continue;
                    return JSON.parse(JSON.stringify(specs));
                }
                queue.push(...(vm.$children || []));
            }
        } catch { /* LSSM internals are optional; fall back to the official catalog. */ }
        return null;
    }

    let missionDataSource = 'Einsatzkatalog';
    async function getMissionTypes(key) {
        const lssmMission = readLssmMission(document, key, currentMissionId);
        if (lssmMission) {
            missionDataSource = 'LSSM-Einsatzhelfer (bereits geladen)';
            return [lssmMission];
        }
        missionDataSource = 'Einsatzkatalog (LSSM nicht bereit oder nicht passend)';
        // Neuer Einsatztyp nach einem Spielupdate fehlt im Speicher → Katalog sofort frisch laden.
        const cached = await readCatalogMission(key);
        if (cached) {
            missionDataSource += ', zwischengespeichert';
            return [cached];
        }
        catalogFetch ??= getJSON('/einsaetze.json').then(trimMissions).finally(() => { catalogFetch = null; });
        const data = await catalogFetch;
        writeCatalog(data); // Asynchron im Hintergrund; die Alarmierung wartet nicht darauf.
        return data;
    }

    // Einsatzkatalog in IndexedDB statt localStorage: Der gekürzte Katalog hat ~2,5 Mio. Zeichen und passt
    // nicht zuverlässig in den localStorage (Limit ~5 MB, mit LSSM geteilt). Schlug das Speichern fehl,
    // lud jedes Einsatzfenster den ~4 MB großen Katalog neu. IndexedDB liest pro Fenster nur einen Einsatz.
    let catalogFetch = null;
    let dbPromise = null;
    function openDB() {
        dbPromise ??= new Promise(resolve => {
            try {
                const request = indexedDB.open('lss-einsatzhelfer', 1);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains('missions')) db.createObjectStore('missions', { keyPath: 'key' });
                    if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(null);
                request.onblocked = () => resolve(null);
            } catch { resolve(null); }
        });
        return dbPromise;
    }

    const idbResult = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });

    async function readCatalogMission(key) {
        const db = await openDB();
        if (!db) return null;
        try {
            const tx = db.transaction(['meta', 'missions'], 'readonly');
            const [meta, record] = await Promise.all([
                idbResult(tx.objectStore('meta').get('catalog')),
                idbResult(tx.objectStore('missions').get(String(key))),
            ]);
            const now = Date.now();
            if (!meta || !Number.isFinite(meta.savedAt) || now < meta.savedAt || now - meta.savedAt >= MISSION_CACHE_TTL) return null;
            return record?.mission ?? null;
        } catch { return null; }
    }

    async function writeCatalog(data) {
        const db = await openDB();
        if (!db) return;
        try {
            // Eine Transaktion: Entweder steht der komplette neue Katalog samt Zeitstempel drin oder nichts.
            const tx = db.transaction(['meta', 'missions'], 'readwrite');
            const missions = tx.objectStore('missions');
            missions.clear();
            for (const mission of data) if (mission?.id != null) missions.put({ key: String(mission.id), mission });
            tx.objectStore('meta').put({ savedAt: Date.now() }, 'catalog');
            await new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
        } catch { /* Ohne Speicher wird beim nächsten Mal wieder geladen. */ }
    }

    // Altlasten früherer Versionen entfernen: Der Katalog im localStorage belegte fast das ganze Limit.
    for (const [name, key] of [['localStorage', MISSION_CACHE_KEY], ['sessionStorage', 'lss-einsatzhelfer.mission-types.v1']]) {
        try { storage(name)?.removeItem(key); } catch { /* egal */ }
    }

    // Fahrzeug-Zwischenspeicher im localStorage, damit alle Tabs/Einsatzfenster ihn teilen.
    // Passt er dort nicht hinein (Speicher voll), Rückfall auf den sessionStorage dieses Tabs.
    const vehicleStores = () => [storage('localStorage'), storage('sessionStorage')].filter(Boolean);

    function readVehicleCache(maxAge) {
        for (const store of vehicleStores()) {
            const entry = readTimedCache(store, VEHICLE_CACHE_KEY, maxAge);
            if (entry && Array.isArray(entry.data)) return { entry, store };
        }
        return null;
    }

    function writeVehicleCache(list, savedAt, preferred) {
        const stores = vehicleStores();
        for (const store of preferred ? [preferred, ...stores.filter(s => s !== preferred)] : stores) {
            if (writeTimedCache(store, VEHICLE_CACHE_KEY, list, savedAt)) {
                // Veraltete Kopie im jeweils anderen Speicher entfernen.
                for (const other of stores) if (other !== store) { try { other.removeItem(VEHICLE_CACHE_KEY); } catch { /* egal */ } }
                return;
            }
        }
    }

    function vehiclesDirtyAt() {
        return Math.max(0, ...vehicleStores().map(store => { try { return Number(store.getItem(VEHICLE_DIRTY_KEY)) || 0; } catch { return 0; } }));
    }

    async function fetchVehicles() {
        const startedAt = Date.now();
        const list = trimVehicles(await getJSON('/api/vehicles'));
        // Eine Antwort, die vor der letzten eigenen Alarmierung angefragt wurde, überschreibt deren Stand nicht.
        if (startedAt >= vehiclesDirtyAt()) writeVehicleCache(list, startedAt);
        return list;
    }

    let backgroundRefresh = null;
    async function getVehicles(maxAge = VEHICLE_CACHE_TTL) {
        const cached = maxAge > 0 ? readVehicleCache(maxAge) : null;
        if (cached) {
            const age = Date.now() - cached.entry.savedAt;
            if (age >= VEHICLE_REFRESH_AFTER && !backgroundRefresh) {
                backgroundRefresh = fetchVehicles().catch(() => null).finally(() => { backgroundRefresh = null; });
            }
            return { list: cached.entry.data, fromCache: true, age };
        }
        return { list: await fetchVehicles(), fromCache: false, age: 0 };
    }

    // Auswahlfelder, die auch nach frischem Abruf keinem eigenen Fahrzeug zuzuordnen sind, sollen nicht
    // bei jedem Alarm erneut einen kompletten Abruf der Fahrzeugliste auslösen.
    const FOREIGN_KEY = 'lss-einsatzhelfer.unmatched-boxes.v1';
    function readForeignIds() {
        try { return new Set(JSON.parse(storage('sessionStorage')?.getItem(FOREIGN_KEY) || '[]')); } catch { return new Set(); }
    }
    function rememberForeignIds(ids) {
        if (!ids.length) return;
        const all = [...new Set([...readForeignIds(), ...ids])].slice(-500);
        try { storage('sessionStorage')?.setItem(FOREIGN_KEY, JSON.stringify(all)); } catch { /* egal */ }
    }

    // Nach eigener Alarmierung den Zwischenspeicher fortschreiben statt ihn wegzuwerfen:
    // sofort alarmierte Fahrzeuge → Status 3, Weiteralarmierungen → diesem Einsatz vorgemerkt.
    function patchVehicleCache(chosen) {
        const now = String(Date.now());
        for (const store of vehicleStores()) { try { store.setItem(VEHICLE_DIRTY_KEY, now); } catch { /* egal */ } }
        const cached = readVehicleCache(VEHICLE_CACHE_TTL);
        if (!cached) return;
        const entry = cached.entry;
        const modes = new Map(chosen.map(v => [String(v.id), v.mode]));
        const list = entry.data.map(v => {
            const mode = modes.get(String(v.id));
            if (!mode) return v;
            return mode === 'queued' ? { ...v, queued_mission_id: currentMissionId }
                : { ...v, fms_real: 3, target_type: 'mission', target_id: currentMissionId };
        });
        writeVehicleCache(list, entry.savedAt, cached.store);
    }

    function buildOwn(list) {
        return new Map(list.map(v => [String(v.id), {
            id: String(v.id), type: Number(v.vehicle_type), state: Number(v.fms_real),
            queuedMissionId: v.queued_mission_id == null || Number(v.queued_mission_id) === 0 ? null : String(v.queued_mission_id),
            queueKnown: Object.hasOwn(v, 'queued_mission_id'),
            targetType: v.target_type, targetId: v.target_id == null ? null : String(v.target_id),
            buildingId: v.building_id == null ? null : String(v.building_id),
            tractiveId: v.tractive_vehicle_id == null ? null : String(v.tractive_vehicle_id),
            tractiveRandom: v.tractive_random ?? null,
        }]));
    }

    async function getFireStationCount() {
        // Nur die Anzahl wird gespeichert, keine Gebäudedaten.
        const local = storage('localStorage');
        const cached = local && readTimedCache(local, FIRE_STATION_CACHE_KEY, FIRE_STATION_CACHE_TTL);
        if (cached && Number.isSafeInteger(cached.data) && cached.data >= 0) return cached.data;
        const count = accountProgress(await getJSON('/api/buildings'), false).fireStations;
        if (local) writeTimedCache(local, FIRE_STATION_CACHE_KEY, count);
        return count;
    }

    function rowType(row, own, id) {
        const raw = row?.getAttribute('vehicle_type_id') ?? row?.querySelector('[vehicle_type_id]')?.getAttribute('vehicle_type_id');
        if (raw != null && /^\d+$/.test(raw)) return Number(raw);
        return own.get(id)?.type;
    }

    function assignedVehicles(own) {
        const result = new Map();
        // Bereits für diesen Einsatz vorgemerkte eigene Fahrzeuge zählen zum Bedarf.
        for (const vehicle of own.values()) {
            if (vehicle.queuedMissionId === currentMissionId) result.set(vehicle.id, { id: vehicle.id, type: vehicle.type });
        }
        const rows = $all('#mission_vehicle_at_mission tr[id^="vehicle_row"], #mission_vehicle_driving tr[id^="vehicle_row"]');
        for (const row of rows) {
            const id = String(row.id.match(/\d+$/)?.[0] || '');
            const type = rowType(row, own, id);
            if (!id || !Number.isInteger(type)) throw Error('Ein bereits alarmiertes Fahrzeug konnte nicht zugeordnet werden.');
            result.set(id, { id, type });
        }
        return [...result.values()];
    }

    function availableVehicles(own, allowQueued = false) {
        return scanVehicles(checkboxes(), own, scanOptions(allowQueued)).available;
    }

    function shortageReport(needed, own, assigned) {
        const scan = scanVehicles(checkboxes(), own, scanOptions());
        const count = (list, types) => list.filter(v => types.includes(v.type)).length;
        const lines = Object.entries(needed).map(([key, n]) => {
            const [label, types] = TYPES[key];
            return `${label}: Bedarf ${n} | unterwegs/vor Ort ${count(assigned, types)} | auswählbar ${count(scan.available, types)} | geladen ${count(scan.loaded, types)} | im Bestand ${count([...own.values()], types)}`;
        });
        const s = scan.stats;
        return `Erkennung: ${own.size} eigene Fahrzeuge, ${s.boxes} Auswahlfelder, ${scan.available.length} auswählbar.\nNicht zugeordnet: ${s.unmatched}; gesperrt: ${s.disabled}; anderer Status: ${s.otherState}; Status unbekannt: ${s.unknownState}.\n\n${lines.join('\n')}`;
    }

    function loadButton() {
        return $all('.missing_vehicles_load').find(b => b.isConnected && !b.disabled &&
            !b.classList.contains('disabled') && b.getAttribute('aria-disabled') !== 'true' && b.getClientRects().length);
    }

    function hasUnloadedCandidate(needed, own, loadedIds) {
        const types = new Set(Object.keys(needed).flatMap(key => TYPES[key][2] ?? TYPES[key][1]));
        if (needed.gwoil || needed.water_tankers || needed.mobile_air_vehicles) { types.add(104); types.add(105); }
        // Nur freie Fahrzeuge (Status 1/2) können durch „Fehlende Fahrzeuge laden“ erscheinen.
        // Fahrzeuge im Einsatz lösten früher einen nutzlosen Ladeklick samt 8 s Wartezeit aus.
        return [...own.values()].some(v => !loadedIds.has(v.id) && types.has(v.type) &&
            (!Number.isInteger(v.state) || [1, 2].includes(v.state)));
    }

    function hasBusyCandidate(needed, own) {
        const types = new Set(Object.keys(needed).flatMap(key => TYPES[key][2] ?? TYPES[key][1]));
        return [...own.values()].some(v => types.has(v.type) && !v.queuedMissionId &&
            (!Number.isInteger(v.state) || [3, 4].includes(v.state)));
    }

    async function loadForPlan(needed, own, stillSame) {
        let result = plan(needed, availableVehicles(own), assignedVehicles(own));
        const deadline = Date.now() + 25000;
        for (let batch = 0; result.missing.length && batch < 3 && Date.now() < deadline; batch++) {
            if (!hasUnloadedCandidate(needed, own, new Set(checkboxes().map(checkboxId)))) break;
            const button = loadButton();
            if (!button) break;
            if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
            if (checkboxes().some(b => b.checked)) throw Error('Die Fahrzeugauswahl wurde verändert. Bitte Auswahl aufheben.');
            const before = new Set(checkboxes().map(checkboxId));
            say(`Lade weitere Fahrzeuge über die Spielfunktion … (${batch + 1}/3)`);
            const grew = await waitForAjax(() => {
                if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
                if (checkboxes().some(b => b.checked)) throw Error('Die Fahrzeugauswahl wurde verändert. Bitte Auswahl aufheben.');
                return checkboxes().some(b => !before.has(checkboxId(b)));
            }, () => button.click(), Math.max(1, Math.min(8000, deadline - Date.now())), pageActivity);
            result = plan(needed, availableVehicles(own), assignedVehicles(own));
            if (!grew) break; // Kein endloses Klicken bei Fehlern / ausgeschöpfter Liste.
        }
        return result;
    }

    async function addQueuedVehicles(needed, own, stillSame, result) {
        if (!activeSettings.queued || !result.missing.length) return result;
        // Kein passendes Fahrzeug im Einsatz (Status 3/4): Tab gar nicht erst öffnen.
        if (!hasBusyCandidate(needed, own)) return result;
        const tab = document.querySelector('#tabs a[tabload="occupied"], #tabs a[href="#occupied"]');
        if (tab && !tab.classList.contains('disabled') && tab.getAttribute('aria-disabled') !== 'true') {
            say('Prüfe Weiteralarmierung für den noch fehlenden Bedarf …');
            await waitForAjax(() => {
                if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
                if (checkboxes().some(b => b.checked)) throw Error('Die Fahrzeugauswahl wurde verändert. Bitte Auswahl aufheben.');
                return checkboxes().some(b => b.closest('#occupied, #vehicle_show_table_occupied, #vehicle_show_table_body_occupied'));
            }, () => tab.click(), 8000, pageActivity);
        }
        if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
        return plan(needed, availableVehicles(own, true), assignedVehicles(own));
    }

    const usableButton = button => !!button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
        !button.classList.contains('disabled') && button.getClientRects().length > 0;

    function alarmButton() {
        return $all('#mission_alarm_btn, #alert_btn').find(usableButton);
    }

    // Knöpfe des Spiels (IDs wie im LSSM-Hotkey-Modul): „Alarmieren und weiter“ und „Nächster Einsatz“.
    function alarmNextButton() {
        return $all('#alert_next_btn').find(usableButton);
    }

    function nextMissionButton() {
        return $all('#mission_next_mission_btn').find(usableButton);
    }

    async function run(send, { light = false, next = false } = {}) {
        if (submitted) return;
        if (busy) {
            if (send) {
                pendingSend = next ? 'next' : 'alarm';
                say(next ? '„Alarmieren und weiter“ ist vorgemerkt und startet direkt nach der laufenden Prüfung …'
                    : 'Alarmierung ist vorgemerkt und startet direkt nach der laufenden Prüfung …');
            }
            return;
        }
        // Bei „weiter“ ohne etwas zu alarmieren: direkt zum nächsten Einsatz (nicht bei Fehlern).
        let nextMission = false;
        busy = true;
        preview.disabled = true;
        // Während der Schnellprüfung bleibt „Alarmieren“ klickbar; der Klick wird vorgemerkt.
        dispatch.disabled = dispatchNext.disabled = !light;
        const added = [];
        const initialURL = location.href;
        const initialHelp = document.querySelector('#mission_help')?.href;
        const stillSame = () => initialURL === location.href && initialHelp === document.querySelector('#mission_help')?.href;
        // Zeitmessung pro Schritt, damit sichtbar ist, wo eine Alarmierung Zeit verliert.
        const t0 = performance.now();
        let tLast = t0;
        const steps = [];
        const seconds = ms => `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
        const mark = label => {
            const now = performance.now();
            if (now - tLast >= 20) steps.push(`${label} ${seconds(now - tLast)}`);
            tLast = now;
        };
        try {
            // Unveränderlicher Einstellungssatz für diesen Vorgang; neue Werte beim nächsten Klick.
            activeSettings = readSettings(window.localStorage);
            if (!initialHelp) throw Error('Der Hilfe-Link dieses Einsatzes fehlt.');
            if (checkboxes().some(box => box.checked)) throw Error('Bitte zuerst die bestehende Fahrzeugauswahl aufheben.');
            const key = missionKey(initialHelp, location.origin);
            say(light ? 'Schnellprüfung beim Öffnen …' : 'Lese Einsatzanforderungen und verfügbare Fahrzeuge …');
            const detectedOwnership = ownMission();
            const needsBuildings = activeSettings.beginner && detectedOwnership === true;
            const catalogPromise = getMissionTypes(key);
            const stationsPromise = needsBuildings ? catalogPromise.then(catalog => {
                const mission = catalog.find(m => String(m.id) === key);
                return mission && Object.keys(mission.requirements || {}).some(k => Object.hasOwn(FIRE_THRESHOLDS, k))
                    ? getFireStationCount() : null;
            }) : Promise.resolve(null);
            let [missions, vehicleData, fireStations] = await Promise.all([catalogPromise, getVehicles(), stationsPromise]);
            mark(vehicleData.fromCache ? 'Daten (Zwischenspeicher)' : 'Daten (Server)');
            if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
            const matches = missions.filter(m => String(m.id) === key);
            if (matches.length !== 1) throw Error(`Einsatztyp ${key} ist nicht eindeutig in der Einsatzliste enthalten.`);
            const ownership = matches[0].additional?.only_alliance_mission ? false : detectedOwnership;
            const beginnerEnabled = activeSettings.beginner;
            const progress = fireStations == null ? { fireStations: null, isOwnMission: false }
                : { fireStations, isOwnMission: beginnerEnabled && ownership === true };
            const skipped = Object.entries(matches[0].requirements).filter(([k, n]) => nonempty(n) && belowThreshold(k, progress) && includeChance(matches[0].chances, k, activeSettings.minChance)).map(([k]) => `${TYPES[k][0]} (ab ${FIRE_THRESHOLDS[k]} Feuerwachen)`);
            const progressInfo = `Datenquelle: ${missionDataSource}\n` + (progress.fireStations == null ? '' : `Ausbaustand: ${progress.fireStations} Feuerwachen einschließlich Kleinwachen.\n`) +
                (!beginnerEnabled ? 'Anfängerregeln: Aus. Keine Reduktion anhand deiner Wachen.' :
                ownership === true ? `Eigener Einsatz: Anfängerregeln aktiv.${skipped.length ? '\nEntfällt: ' + skipped.join(', ') : ''}` :
                    ownership === false ? 'Fremder Einsatz: keine Reduktion anhand deiner Wachen.' :
                        'Anfängerregeln: An, aber Einsatzbesitzer nicht erkannt. Keine Reduktion; Einsatz nach Möglichkeit im Hauptfenster des Spiels öffnen.');
            const patientCount = currentPatientCount(matches[0]);
            const patientInfo = (['700', '700-0'].includes(String(matches[0].id)) || /^bewusstlose person am lkw[ -]steuer$/i.test(String(matches[0].name || '').trim())) ? 'Feste Sonderregel: RTW + NEF oder ein NAW/RTH, auch vor Erscheinen des Patienten.' : (String(matches[0].id) === '147' || String(matches[0].name || '').trim().toLocaleLowerCase('de-DE') === 'krankentransport') ? 'Krankentransport: ausschließlich 1 KTW, kein RTW-Rückfall.' : matches[0].additional?.patient_at_end_of_mission === true && !patientCount ? 'Patient erscheint zum Einsatzende. Ein RTW wird vorab eingeplant.' : patientCount === null ? 'Aktuelle Patientenzahl unbekannt.' : `Aktuelle Patienten am Einsatz: ${patientCount}`;
            // Teilalarmierung: Unterstütztes wird geplant, der Rest als „manuell“ ausgewiesen statt alles abzubrechen.
            const { needed, unsupported } = activeSettings.partial
                ? requirementsDetailed(matches[0], progress, activeSettings.minChance, patientCount)
                : { needed: requirements(matches[0], progress, activeSettings.minChance, patientCount), unsupported: [] };
            let own = buildOwn(vehicleData.list);
            // Eigene AAO für diese Einsatzart (Menü „Einsatz-AAO“). Ohne Eintrag bleibt alles automatisch.
            const customEntry = readCustomAao(window.localStorage)[key];
            const customChanges = customEntry ? applyCustomAao(needed, customEntry) : [];
            const customInfo = customEntry ? `Eigene AAO aktiv${customChanges.length ? `: ${customChanges.join(', ')}` : ' (entspricht der Automatik)'}` : '';
            // Rote Meldung des Spiels: was dort fehlt, wird zusätzlich eingeplant (auch unter der %-Schwelle).
            const missingBoxInfo = activeSettings.missingText ? applyMissingBox(needed, unsupported, own) : '';
            const progressInfoAll = [progressInfo, customInfo, missingBoxInfo].filter(Boolean).join('\n');
            const manualInfo = unsupported.length ? `\n\nManuell prüfen/alarmieren (vom Helfer nicht abgedeckt):\n${unsupported.join('\n')}` : '';
            if (!Object.keys(needed).length) {
                if (next) nextMission = true;
                say(`${progressInfoAll}\n` + (unsupported.length
                    ? 'Keine Anforderung, die der Helfer selbst abdecken kann. Es wurde nichts alarmiert.'
                    : customEntry ? 'Nach deiner eigenen AAO bleibt kein Fahrzeugbedarf übrig. Es wurde nichts alarmiert.'
                    : `Nach Wachenschwellen und ${activeSettings.minChance}-%-Grenze bleibt kein Fahrzeugbedarf übrig. Es wurde nichts alarmiert.`) + manualInfo);
                return;
            }
            // Schnellprüfung: nur lesen, nichts im Spiel anklicken (kein Nachladen, kein Tab-Wechsel, keine Beladung).
            const compute = async own => {
                if (light) {
                    const r = plan(needed, availableVehicles(own, activeSettings.queued), assignedVehicles(own));
                    mark('Planung');
                    return r;
                }
                let r = await loadForPlan(needed, own, stillSame);
                mark('Nachladen/Planung');
                r = await addQueuedVehicles(needed, own, stillSame, r);
                mark('Weiteralarmierung');
                r = await cargoFallback(needed, own, stillSame, r, pageActivity);
                mark('GW-L');
                return r;
            };
            const unmatchedBoxIds = own => checkboxes().map(checkboxId).filter(id => id && !own.has(id));
            if (!vehicleData.fromCache) rememberForeignIds(unmatchedBoxIds(own));
            let result = await compute(own);
            // Zwischengespeicherte Fahrzeugdaten nur, solange sie eindeutig passen: unbekannte Auswahlfelder
            // (z. B. gerade gekauftes Fahrzeug) oder Weiteralarmierung mit über 30 s alten Daten → einmal frisch laden.
            // Felder, die auch nach frischem Abruf unbekannt bleiben, lösen keinen erneuten Abruf mehr aus.
            if (vehicleData.fromCache) {
                const foreign = readForeignIds();
                const unknownBoxes = unmatchedBoxIds(own).filter(id => !foreign.has(id));
                const staleQueue = result.chosen.some(v => v.mode === 'queued') && vehicleData.age > 30000;
                if (unknownBoxes.length || staleQueue) {
                    say('Aktualisiere Fahrzeugdaten …');
                    vehicleData = await getVehicles(0);
                    mark('Fahrzeugliste neu');
                    if (!stillSame()) throw Error('Der Einsatz hat sich geändert. Bitte neu prüfen.');
                    own = buildOwn(vehicleData.list);
                    rememberForeignIds(unmatchedBoxIds(own));
                    result = await compute(own);
                }
            }
            if (currentPatientCount(matches[0]) !== patientCount) throw Error('Die Patientenzahl hat sich während der Berechnung geändert. Bitte erneut prüfen/alarmieren.');
            const assigned = assignedVehicles(own);
            const cargoInfo = result.chosen.filter(v => v.cargoRole).map(v => `GW-L ${v.id}: RC als ${TYPES[v.cargoRole][0]}`).join('\n');
            const byId = new Map(result.chosen.map(v => [v.id, v]));
            const towInfo = result.chosen.filter(v => v.towedBy).map(v => {
                const tractor = byId.get(v.towedBy);
                return `${vehicleName(v)} ← gezogen von ${tractor ? vehicleName(tractor) : `Fzg. ${v.towedBy}`}`;
            }).join('\n');
            const summary = Object.entries(needed).map(([k, n]) => `${n} × ${TYPES[k][0]}`).join('\n') + (cargoInfo ? `\nGW-L-Testplanung:\n${cargoInfo}` : '') +
                (towInfo ? `\nAnhänger mit Zugfahrzeug:\n${towInfo}` : '');
            const queuedCount = result.chosen.filter(v => v.mode === 'queued').length;
            const dispatchSummary = `${result.chosen.length - queuedCount} sofort, ${queuedCount} zur Weiteralarmierung nach dem aktuellen Einsatz`;
            const missingInfo = result.missing.length ? `\n\nNoch offen / später nachalarmieren:\n${result.missing.join('\n')}` : '';
            const lightNote = light ? '\n\n(Schnellprüfung beim Öffnen: ohne Nachladen weiterer Fahrzeuge und ohne GW-L-Beladung. „Bedarf alarmieren“ rechnet vollständig neu.)' : '';
            if (!result.chosen.length) {
                if (next) nextMission = true;
                say(`${progressInfoAll}\n${patientInfo}\n${result.missing.length ? `Keine weiteren passenden Fahrzeuge auswählbar. Es wurde nichts alarmiert.${missingInfo}\n\n${shortageReport(needed, own, assigned)}` : `Der berechnete Fahrzeugbedarf ist bereits abgedeckt.\n${summary}`}${manualInfo}${lightNote}`);
                return;
            }
            if (!send) {
                say(`${matches[0].name}\n${progressInfoAll}\n\n${patientInfo}\nBedarf mit ${activeSettings.minChance}-%-Schwelle${customEntry ? ' und eigener AAO' : ''}:\n${summary}\n\n${assigned.length} Fahrzeuge bereits zugeordnet/vorgemerkt.\nZusätzlich: ${dispatchSummary}.${missingInfo}${manualInfo}\n„Bedarf alarmieren“ berechnet neu und sendet die verfügbaren Fahrzeuge auch bei offenem Restbedarf. Nachforderungen unter der eingestellten Schwelle müssen ggf. manuell alarmiert werden.${lightNote}`);
                return;
            }
            if (!stillSame() || checkboxes().some(box => box.checked)) throw Error('Einsatz oder Auswahl wurde während der Berechnung geändert. Bitte erneut versuchen.');
            if (!alarmButton() && !(next && alarmNextButton())) throw Error('Der normale Alarmieren-Knopf wurde nicht gefunden oder ist gesperrt.');
            for (const v of result.chosen) {
                if (!v.box.isConnected || v.box.disabled || v.box.checked || dispatchMode(v.box, v, scanOptions()) !== v.mode) throw Error('Fahrzeugliste hat sich geändert. Bitte erneut versuchen.');
                // Das Beladen kann den GW-L automatisch auswählen; auch im Fehlerfall zurücknehmen.
                added.push(v.box);
                await confirmCargo(v, stillSame);
                if (!v.box.checked) v.box.click();
                if (!v.box.checked) throw Error(`Fahrzeug ${v.id} ließ sich nicht auswählen.`);
            }
            // Nächster Event-Loop-Durchlauf statt künstlicher Mindestwartezeit.
            await wait(0);
            mark('Fahrzeuge anhaken');
            if (currentPatientCount(matches[0]) !== patientCount) throw Error('Die Patientenzahl hat sich geändert. Auswahl zurückgenommen; bitte erneut alarmieren.');
            const actual = new Set(checkboxes().filter(b => b.checked).map(checkboxId));
            if (result.chosen.some(v => v.cargoAutoApplied && !cargoApplied(v))) throw Error('GW-L-Beladung wurde verändert. Alarmierung abgebrochen; Beladung bitte prüfen.');
            if (!stillSame() || actual.size !== result.chosen.length || result.chosen.some(v => !actual.has(v.id) || dispatchMode(v.box, v, scanOptions()) !== v.mode)) {
                throw Error('Die Auswahl wurde vom Spiel oder einem anderen Script verändert. Alarmierung abgebrochen.');
            }
            // „Weiter“: Knopf „Alarmieren und weiter“ des Spiels; gibt es keinen nächsten Einsatz, normal alarmieren.
            // Liegt noch ein Event-Gegenstand im Einsatz, bleibt das Fenster offen (sonst wäre er weg).
            checkEventItems();
            const eventHold = next && eventItemLabels().length > 0;
            const nextButton = next && !eventHold ? alarmNextButton() : null;
            const button = nextButton || alarmButton();
            if (!button) throw Error('Alarmieren ist momentan nicht möglich.');
            submitted = true;
            // Eigene Alarmierung ändert Status/Folgeaufträge: Zwischenspeicher fortschreiben.
            patchVehicleCache(result.chosen);
            const partialDispatch = result.missing.length || unsupported.length;
            const nextNote = !next ? '' : eventHold ? '\n🎁 Nicht weitergeschaltet: In diesem Einsatz liegt noch ein Event-Gegenstand – erst einsammeln.'
                : nextButton ? '\nWeiter zum nächsten Einsatz …' : '\nKein „Alarmieren und weiter“ verfügbar (letzter Einsatz?) – normal alarmiert.';
            say(`${progressInfoAll}\n${patientInfo}\n${partialDispatch ? 'Teilalarmierung' : 'Alarmierung'} ausgelöst: ${dispatchSummary}.${missingInfo}${manualInfo}\nBitte die Rückmeldung des Spiels prüfen. Zum Nachalarmieren das Einsatzfenster neu öffnen; bereits zugeordnete Fahrzeuge werden angerechnet.${nextNote}`);
            button.click();
        } catch (error) {
            if (!submitted) for (const box of added.reverse()) if (box.isConnected && box.checked) box.click();
            say(error instanceof Error ? error.message : String(error));
        } finally {
            mark('Rest');
            status.textContent += `\n\n⏱ ${steps.length ? steps.join(' · ') + ' · ' : ''}gesamt ${seconds(performance.now() - t0)}`;
            busy = false;
            dispatch.disabled = preview.disabled = dispatchNext.disabled = submitted;
            if (nextMission && !submitted && (checkEventItems(), eventItemLabels().length)) {
                status.textContent += '\n🎁 Nicht weitergeschaltet: In diesem Einsatz liegt noch ein Event-Gegenstand – erst einsammeln.';
            } else if (nextMission && !submitted) {
                const button = nextMissionButton();
                if (button) { status.textContent += '\nNichts zu alarmieren – weiter zum nächsten Einsatz …'; button.click(); }
                else status.textContent += '\nKein nächster Einsatz verfügbar.';
            } else if (pendingSend) {
                const mode = pendingSend;
                pendingSend = false;
                if (!submitted) run(true, { next: mode === 'next' });
            }
        }
    }

    const isEditable = el => !!el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName || ''));

    function focusMissionWindow() {
        // Damit Tastenkürzel im Einsatzfenster ankommen. Nicht, während irgendwo getippt wird (z. B. Chat).
        try { if (window.parent !== window && isEditable(window.parent.document.activeElement)) return; }
        catch { /* Hauptfenster nicht zugänglich. */ }
        if (isEditable(document.activeElement)) return;
        panel.tabIndex = -1;
        panel.style.outline = 'none';
        panel.focus({ preventScroll: true });
    }

    // Woher die Wartezeit beim Öffnen kommt: Server des Spiels, Übertragung, Seitenaufbau (Spiel + andere
    // Scripte wie LSSM, bis Userscripts starten dürfen) und der Anteil dieses Helfers.
    function windowTiming() {
        const nav = performance.getEntriesByType?.('navigation')?.[0];
        const fmt = ms => `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
        const parts = [];
        const add = (label, ms) => { if (Number.isFinite(ms) && ms >= 0) parts.push(`${label} ${fmt(ms)}`); };
        if (nav) {
            add('Spielserver', nav.responseStart - nav.requestStart);
            add('Übertragung', nav.responseEnd - nav.responseStart);
            add('Seitenaufbau (Spiel & andere Scripte)', scriptStart - nav.responseEnd);
        }
        add('Helfer', performance.now() - scriptStart);
        return `Fenster geladen: ${parts.join(' · ')}`;
    }

    // Bereiche mit Texten/Namen von Spielern oder Fahrzeuglisten: dort nie nach Event-Gegenständen suchen.
    const EVENT_IGNORE = '#lss-einsatzhelfer, [id^="lss-einsatzhelfer-"], #missing_text, #vehicle_show_table_all, [id^="vehicle_show_table"], ' +
        '#mission_vehicle_at_mission, #mission_vehicle_driving, #mission_replies, #mission_reply_content, .mission_reply, ' +
        '#mission-aao-group, .aao, .aao_btn, a[id^="aao_"], .vehicle_group, nav, .navbar';
    let eventBanner;
    let eventHits = [];
    let eventCheckScheduled = false;

    // Anklickbar = Link, Knopf, Bildknopf, Klick-Handler im HTML oder Hand-Zeiger. Einsammeln geht nur per Klick;
    // reine Bilder (Abzeichen, Deko) fallen damit heraus.
    const isClickable = el => !!el.closest('a[href], button, input[type="image"], [onclick], [role="button"]') ||
        getComputedStyle(el).cursor === 'pointer';

    function findEventItems() {
        const hits = [];
        const ignored = readEventIgnore(window.localStorage);
        // Ganze Abzeichen-Bereiche überspringen (auch ein neutrales Bild in einem „badge“-Container).
        const badgeArea = '[class*="badge" i], [id*="badge" i], [href*="badge" i], [class*="award" i], [class*="abzeichen" i]';
        for (const el of document.body.querySelectorAll('img, a, button, input[type="image"], [style*="background"], [class], [id]')) {
            if (/^(script|style|link|meta|html|body)$/i.test(el.tagName) || el.closest(EVENT_IGNORE)) continue;
            if (el.closest(badgeArea)) continue;
            const isImage = /^img$/i.test(el.tagName) || el.type === 'image';
            const signature = [el.id, typeof el.className === 'string' ? el.className : el.getAttribute('class'),
                el.getAttribute('src'), el.getAttribute('href'),
                // Vom Inline-Style nur Hintergrundbilder (nicht die eigene Umrandung des Helfers).
                (el.getAttribute('style') || '').match(/background[^;]*/gi)?.join(' '),
                isImage ? el.getAttribute('alt') : '', isImage ? el.getAttribute('title') : ''].filter(Boolean).join(' ');
            if (!signature || !classifyEventSignature(signature) || isBadgeSignature(signature)) continue;
            if (ignored.has(eventFingerprint(signature))) continue;
            // Nur sichtbare, „anklickbare“ Dinge – keine seitenfüllende Saison-Deko oder Hintergründe.
            const rect = el.getBoundingClientRect();
            if (!el.getClientRects().length || rect.width < 8 || rect.height < 8 || rect.width > window.innerWidth * 0.6) continue;
            if (!isClickable(el)) continue;
            // Verschachtelte Treffer (z. B. Link „easter_egg“ mit Santa-Bild darin) sind EIN Gegenstand:
            // Merkmale zusammenführen, damit das eindeutige Bild über die alte Oster-Bezeichnung entscheidet.
            const nested = hits.find(hit => hit.el.contains(el) || el.contains(hit.el));
            if (nested) {
                nested.signatures.push(signature);
                if (el.contains(nested.el)) nested.el = el;
                continue;
            }
            hits.push({ el, signatures: [signature] });
        }
        const now = new Date();
        for (const hit of hits) hit.kind = resolveEventKind(hit.signatures, now);
        return hits;
    }

    function checkEventItems() {
        if (!panel?.isConnected || !activeOrStoredSettings().eventHint) return;
        try { eventHits = findEventItems(); } catch { eventHits = []; }
        // Umrandung von Elementen entfernen, die nicht mehr als Gegenstand gelten (z. B. ausgeblendet).
        const current = new Set(eventHits.map(hit => hit.el));
        for (const old of document.querySelectorAll('[data-lss-eh-event]')) {
            if (current.has(old)) continue;
            delete old.dataset.lssEhEvent;
            old.style.outline = old.style.outlineOffset = old.style.borderRadius = '';
        }
        for (const { el, kind } of eventHits) {
            if (el.dataset.lssEhEvent === kind) continue;
            el.dataset.lssEhEvent = kind;
            el.style.outline = `3px solid ${eventKindInfo(kind).colors[1]}`;
            el.style.outlineOffset = '2px';
            el.style.borderRadius = '4px';
        }
        const kinds = [...new Set(eventHits.map(hit => hit.kind))];
        if (!kinds.length) { eventBanner?.remove(); eventBanner = null; return; }
        const info = eventKindInfo(kinds[0]);
        const count = kind => eventHits.filter(hit => hit.kind === kind).length;
        const text = kinds.map(kind => {
            const k = eventKindInfo(kind);
            const n = count(kind);
            return `${k.emoji} ${n > 1 ? `${n}× ` : ''}${k.item} im Einsatz (${k.event})`;
        }).join(' · ') + ' – zum Einsammeln selbst anklicken (farbig umrandet).';
        if (!eventBanner) {
            eventBanner = document.createElement('div');
            eventBanner.className = 'lss-eh-event';
            const label = document.createElement('span');
            const show = document.createElement('button');
            show.type = 'button';
            show.className = 'btn btn-default btn-xs';
            show.style.marginLeft = '8px';
            show.textContent = 'Zeigen';
            show.addEventListener('click', () => eventHits[0]?.el.scrollIntoView({ block: 'center', behavior: 'smooth' }));
            // Fehlerkennung selbst abstellen: diese Art Element künftig in allen Einsätzen ignorieren.
            const hide = document.createElement('button');
            hide.type = 'button';
            hide.className = 'btn btn-default btn-xs';
            hide.style.marginLeft = '6px';
            hide.textContent = 'Kein Gegenstand – ausblenden';
            hide.title = 'Das Markierte ist nichts zum Einsammeln (z. B. ein Abzeichen). Künftig in allen Einsätzen ignorieren; zurücksetzen in den Einstellungen.';
            hide.addEventListener('click', () => {
                try { addEventIgnore(window.localStorage, eventHits.flatMap(hit => hit.signatures)); } catch { /* Speicher voll */ }
                checkEventItems();
            });
            eventBanner.append(label, show, hide);
            panel.querySelector('strong')?.after(eventBanner);
        }
        eventBanner.dataset.kind = kinds[0];
        eventBanner.style.cssText = `margin-top:8px;padding:6px 10px;border-radius:4px;font-weight:bold;` +
            `background:${info.colors[0]};border:2px solid ${info.colors[1]};color:${info.colors[2]}`;
        // Woran erkannt (Maus darüber) – hilft, falls ein Event einmal falsch zugeordnet wird.
        eventBanner.title = `Erkannt an: ${eventHits.flatMap(hit => hit.signatures).join(' | ').slice(0, 400)}`;
        if (eventBanner.firstChild.textContent !== text) eventBanner.firstChild.textContent = text;
    }

    function activeOrStoredSettings() {
        try { return readSettings(window.localStorage); } catch { return { ...DEFAULT_SETTINGS }; }
    }

    function scheduleEventCheck() {
        if (eventCheckScheduled) return;
        eventCheckScheduled = true;
        // Etwas verzögert: das Spiel/Event-Script baut Gegenstände oft erst nach dem Laden ein.
        setTimeout(() => { eventCheckScheduled = false; checkEventItems(); }, 250);
    }

    // Event-Arten der noch vorhandenen Gegenstände (z. B. ['christmas']).
    const eventItemLabels = () => [...new Set(eventHits.filter(hit => hit.el.isConnected).map(hit => hit.kind))];

    function mount() {
        if (document.getElementById('lss-einsatzhelfer')) return;
        const heading = document.querySelector('#missionH1');
        if (!heading) return;
        let settings = { ...DEFAULT_SETTINGS };
        try { settings = readSettings(window.localStorage); } catch { /* Standardwerte. */ }
        panel = document.createElement('section');
        panel.id = 'lss-einsatzhelfer';
        panel.style.cssText = 'padding:12px;margin:12px 0;border:1px solid #7a9bad;border-radius:6px;background:#eef6fa;color:#173649';
        const title = document.createElement('strong');
        title.textContent = `Einsatzhelfer · Beta ${SCRIPT_VERSION} (LSSM/GW-L-Test)`;
        const buttons = document.createElement('div');
        buttons.style.marginTop = '8px';
        preview = document.createElement('button');
        preview.type = 'button';
        preview.className = 'btn btn-default';
        preview.textContent = settings.hotkeys ? 'Bedarf prüfen (Alt+P)' : 'Bedarf prüfen';
        preview.addEventListener('click', () => run(false));
        dispatch = document.createElement('button');
        dispatch.type = 'button';
        dispatch.className = 'btn btn-success';
        dispatch.style.marginLeft = '8px';
        dispatch.textContent = settings.hotkeys ? 'Bedarf alarmieren (Alt+A)' : 'Bedarf alarmieren';
        dispatch.addEventListener('click', () => run(true));
        status = document.createElement('div');
        status.setAttribute('role', 'status');
        status.style.cssText = 'white-space:pre-wrap;margin-top:8px';
        status.textContent = 'Einstellungen: auf der Hauptseite unter „⚙ Einsatzhelfer“.';
        dispatchNext = document.createElement('button');
        dispatchNext.type = 'button';
        dispatchNext.className = 'btn btn-success';
        dispatchNext.style.marginLeft = '8px';
        dispatchNext.title = 'Alarmiert den Bedarf über „Alarmieren und weiter“ des Spiels. Ist nichts zu alarmieren, geht es direkt zum nächsten Einsatz.';
        dispatchNext.textContent = settings.hotkeys ? 'Alarmieren & weiter (Alt+W)' : 'Alarmieren & weiter';
        dispatchNext.addEventListener('click', () => run(true, { next: true }));
        // Eigene AAO für genau diese Einsatzart bearbeiten; danach neu prüfen.
        const aaoButton = document.createElement('button');
        aaoButton.type = 'button';
        aaoButton.className = 'btn btn-default';
        aaoButton.style.marginLeft = '8px';
        aaoButton.title = 'Festlegen, welche Fahrzeuge der Helfer bei dieser Einsatzart schickt (leer = automatisch)';
        aaoButton.textContent = '📋 AAO';
        aaoButton.addEventListener('click', async () => {
            try {
                const help = document.querySelector('#mission_help')?.href;
                if (!help) throw Error('Hilfe-Link des Einsatzes fehlt.');
                const key = missionKey(help, location.origin);
                const mission = (await getMissionTypes(key)).find(m => String(m.id) === key);
                if (!mission) throw Error(`Einsatztyp ${key} nicht im Katalog gefunden.`);
                openAaoEditor(document, key, mission, () => { if (!busy && !submitted) run(false, { light: true }); });
            } catch (error) {
                say(`AAO-Menü: ${error instanceof Error ? error.message : error}`);
            }
        });
        buttons.append(preview, dispatch, dispatchNext, aaoButton);
        const loadInfo = document.createElement('div');
        loadInfo.style.cssText = 'font-size:12px;color:#526b7b;margin-top:4px';
        panel.append(title, loadInfo, buttons, status);
        heading.insertAdjacentElement('afterend', panel);
        loadInfo.textContent = windowTiming();
        checkEventItems();
        // Event-Gegenstände erscheinen teils erst nach dem Laden (eigene Scripte des Spiels).
        setTimeout(scheduleEventCheck, 1000);
        setTimeout(scheduleEventCheck, 3000);
        if (backgroundFrame) {
            // Unsichtbares Fenster: kein Fokus, keine Schnellprüfung. Nur der eine Auftrag aus der Einsatzliste.
            if (!backgroundFrame.autoRun || autoChecked) return;
            autoChecked = true;
            const report = async () => {
                // Event-Gegenstände werden teils erst kurz nach dem Laden eingebaut: mind. 1 s ab Start abwarten.
                // Nach dem Absenden NICHT warten: das Fenster lädt sofort die Antwortseite, die Meldung ginge verloren.
                checkEventItems();
                if (!submitted && !eventItemLabels().length) await wait(Math.max(0, 1000 - (performance.now() - scriptStart)));
                try {
                    checkEventItems();
                    window.parent.postMessage({ type: 'lss-einsatzhelfer:result', missionId: currentMissionId,
                        submitted, text: status.textContent, eventItems: eventItemLabels() }, location.origin);
                } catch { /* Hauptseite nicht erreichbar. */ }
            };
            waitForDOM(() => checkboxes().length > 0, () => {}, 4000, document.body)
                .catch(() => false)
                .then(() => run(true))
                .finally(report);
            return;
        }
        if (settings.hotkeys) focusMissionWindow();
        if (settings.autoCheck && !autoChecked) {
            autoChecked = true;
            // Kurz auf die Fahrzeugliste warten; danach auch ohne Liste prüfen (zeigt dann den Grund).
            waitForDOM(() => checkboxes().length > 0, () => {}, 4000, document.body)
                .catch(() => false)
                .then(() => run(false, { light: true }));
        }
    }

    document.addEventListener('keydown', event => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
        if (!['KeyA', 'KeyP', 'KeyW'].includes(event.code)) return;
        if (isEditable(event.target) || !panel?.isConnected) return;
        let settings;
        try { settings = readSettings(window.localStorage); } catch { return; }
        if (!settings.hotkeys) return;
        event.preventDefault();
        event.stopPropagation();
        run(event.code !== 'KeyP', { next: event.code === 'KeyW' });
    }, true);

    mount();
    const observer = new MutationObserver(mutations => {
        mount();
        if (mutations.some(m => !panel?.contains(m.target))) scheduleEventCheck();
    });
    observer.observe(document.body, { childList: true, subtree: true });
})();
