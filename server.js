const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const DEFAULT_CORPUS_PATH = path.join(__dirname, 'default_corpus.json');

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Helper to load and save DB
function readDatabase() {
    let needsReset = !fs.existsSync(DB_FILE);
    if (!needsReset) {
        try {
            const raw = fs.readFileSync(DB_FILE, 'utf8');
            const data = JSON.parse(raw);
            // Reset if db lacks phonetic_us or has fewer than 400 words (triggering upgrade to new 506 words)
            if (!data.corpus || data.corpus.length < 400 || !data.corpus[0].phonetic_us) {
                needsReset = true;
            }
        } catch (e) {
            needsReset = true;
        }
    }

    if (needsReset) {
        let initialList = [];
        if (fs.existsSync(DEFAULT_CORPUS_PATH)) {
            try {
                const corpusRaw = fs.readFileSync(DEFAULT_CORPUS_PATH, 'utf8');
                initialList = JSON.parse(corpusRaw);
            } catch (e) {
                console.error("Failed to parse default_corpus.json, falling back to empty list", e);
            }
        }

        const initialCorpus = initialList.map((item, idx) => ({
            id: idx + 1,
            word: item.word,
            phonetic_uk: item.phonetic_uk || "",
            phonetic_us: item.phonetic_us || "",
            pos: item.pos || "v.",
            category: item.category || "academic",
            definition: item.definition || "",
            sentence: item.sentence || "",
            sentence_cn: item.sentence_cn || "",
            collocations: item.collocations || [],
            synonyms: item.synonyms || [],
            
            // SM-2 fields
            status: "new",
            easeFactor: 2.5,
            repetitions: 0,
            interval: 0,
            nextReviewDate: null
        }));

        const db = {
            config: {
                quotaNew: 20, // Daily quota set to 20 words
                quotaReview: 60,
                focusCategories: ["environment", "education", "academic"]
            },
            corpus: initialCorpus,
            sessions: {}
        };
        writeDatabase(db);
        return db;
    }

    try {
        const raw = fs.readFileSync(DB_FILE, 'utf8');
        return JSON.parse(raw);
    } catch (e) {
        console.error("Database reading error:", e);
        return null;
    }
}

function writeDatabase(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function getTodayString() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// Spaced Repetition (SM-2) Session Generator on Server
function getOrCreateSession(db, todayStr) {
    if (db.sessions[todayStr]) {
        return db.sessions[todayStr];
    }

    const corpus = db.corpus;
    const focus = db.config.focusCategories || [];

    // 1. Identify reviews: status != 'new' and nextReviewDate <= today timestamp
    const nowTime = new Date().setHours(23, 59, 59, 999);
    let dueReviews = corpus.filter(w => w.status !== "new" && w.nextReviewDate && w.nextReviewDate <= nowTime);
    dueReviews.sort((a, b) => a.nextReviewDate - b.nextReviewDate);
    const reviewList = dueReviews.slice(0, db.config.quotaReview).map(w => w.id);

    // 2. Identify new words
    let newCandidates = corpus.filter(w => w.status === "new");
    let focusNew = newCandidates.filter(w => focus.includes(w.category));
    let nonFocusNew = newCandidates.filter(w => !focus.includes(w.category));

    let selectedNew = [];
    focusNew.forEach(w => {
        if (selectedNew.length < db.config.quotaNew) selectedNew.push(w);
    });
    nonFocusNew.forEach(w => {
        if (selectedNew.length < db.config.quotaNew) selectedNew.push(w);
    });
    const newList = selectedNew.map(w => w.id);

    // 3. Assemble active queue
    const activeQueue = [
        ...newList.map(id => ({ id, mode: "new", step: 1 })),
        ...reviewList.map(id => ({ id, mode: "review", step: 1 }))
    ];

    const session = {
        date: todayStr,
        newList: newList,
        reviewList: reviewList,
        activeQueue: activeQueue,
        listeningSeconds: 0
    };

    db.sessions[todayStr] = session;
    writeDatabase(db);
    return session;
}

// REST API Router

// Get Corpus & Configuration
app.get('/api/corpus', (req, res) => {
    const db = readDatabase();
    res.json({ corpus: db.corpus, config: db.config });
});

// Get Today's Session
app.get('/api/session', (req, res) => {
    const db = readDatabase();
    const todayStr = getTodayString();
    const session = getOrCreateSession(db, todayStr);
    res.json(session);
});

// Word review rating submission (SM-2 update)
app.post('/api/word/review', (req, res) => {
    const { id, quality } = req.body;
    const db = readDatabase();
    const todayStr = getTodayString();
    const session = getOrCreateSession(db, todayStr);

    const wordItem = db.corpus.find(w => w.id === parseInt(id));
    if (!wordItem) {
        return res.status(404).json({ error: "Word not found" });
    }

    // quality: 0 (Forgot/Wrong), 3 (Good), 5 (Easy)
    let q = parseInt(quality);
    if (isNaN(q) || q < 0) q = 3;

    if (q < 3) {
        wordItem.repetitions = 0;
        wordItem.interval = 1;
    } else {
        if (wordItem.repetitions === 0) {
            wordItem.interval = 1;
        } else if (wordItem.repetitions === 1) {
            wordItem.interval = 6;
        } else {
            wordItem.interval = Math.round(wordItem.interval * wordItem.easeFactor);
        }
        wordItem.repetitions++;
    }

    // Update easeFactor: EF' = EF + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02))
    wordItem.easeFactor = wordItem.easeFactor + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02));
    if (wordItem.easeFactor < 1.3) wordItem.easeFactor = 1.3;

    const nextReview = new Date();
    nextReview.setDate(nextReview.getDate() + wordItem.interval);
    nextReview.setHours(0, 0, 0, 0);
    wordItem.nextReviewDate = nextReview.getTime();

    // Mark status
    if (wordItem.repetitions >= 4) {
        wordItem.status = "mastered";
    } else {
        wordItem.status = "learning";
    }

    // Remove from activeQueue if correct/easy, or push to end of queue if forgot/wrong
    if (q >= 3) {
        session.activeQueue = session.activeQueue.filter(item => item.id !== parseInt(id));
    } else {
        // Move to the back of the queue to re-test
        const curItem = session.activeQueue.find(item => item.id === parseInt(id));
        if (curItem) {
            curItem.step = 1; // reset step to 1
            session.activeQueue = session.activeQueue.filter(item => item.id !== parseInt(id));
            session.activeQueue.push(curItem);
        }
    }

    writeDatabase(db);
    res.json({ success: true, word: wordItem, session });
});

// Spell Check checking API
app.post('/api/word/spell-check', (req, res) => {
    const { id, spelling } = req.body;
    const db = readDatabase();
    const todayStr = getTodayString();
    const session = getOrCreateSession(db, todayStr);

    const wordItem = db.corpus.find(w => w.id === parseInt(id));
    if (!wordItem) {
        return res.status(404).json({ error: "Word not found" });
    }

    const userVal = (spelling || "").trim().toLowerCase();
    const correctVal = wordItem.word.trim().toLowerCase();

    if (userVal === correctVal) {
        // Correct spell check: progresses SM-2 status
        if (wordItem.status === "new") {
            wordItem.status = "learning";
            wordItem.repetitions = 1;
            wordItem.interval = 1;
            const nextReview = new Date();
            nextReview.setDate(nextReview.getDate() + 1);
            nextReview.setHours(0, 0, 0, 0);
            wordItem.nextReviewDate = nextReview.getTime();
        }

        // Remove from active queue
        session.activeQueue = session.activeQueue.filter(item => item.id !== parseInt(id));
        writeDatabase(db);
        res.json({ success: true, word: wordItem, session });
    } else {
        // Spelling mistake: reset SM-2 repetitions/intervals & push to back of queue
        wordItem.repetitions = 0;
        wordItem.interval = 1;
        const nextReview = new Date();
        nextReview.setDate(nextReview.getDate() + 1);
        nextReview.setHours(0, 0, 0, 0);
        wordItem.nextReviewDate = nextReview.getTime();
        if (wordItem.status !== "new") {
            wordItem.status = "learning";
        }

        const curItem = session.activeQueue.find(item => item.id === parseInt(id));
        if (curItem) {
            curItem.step = 1; // reset step to 1
            session.activeQueue = session.activeQueue.filter(item => item.id !== parseInt(id));
            session.activeQueue.push(curItem);
            writeDatabase(db);
        }
        res.json({ success: false, word: wordItem, session });
    }
});

// Bypass / Exempt Word
app.post('/api/word/bypass/:id', (req, res) => {
    const { id } = req.params;
    const db = readDatabase();
    const todayStr = getTodayString();
    const session = getOrCreateSession(db, todayStr);

    const wordItem = db.corpus.find(w => w.id === parseInt(id));
    if (!wordItem) {
        return res.status(404).json({ error: "Word not found" });
    }

    wordItem.status = "mastered";
    wordItem.repetitions = 99;
    wordItem.interval = 365;
    const now = new Date();
    now.setFullYear(now.getFullYear() + 1);
    wordItem.nextReviewDate = now.getTime();

    // Remove from active queues
    session.activeQueue = session.activeQueue.filter(item => item.id !== parseInt(id));

    writeDatabase(db);
    res.json({ success: true, session });
});

// Inject Custom Word
app.post('/api/word/inject', (req, res) => {
    const { word, phonetic_uk, phonetic_us, pos, category, definition, sentence, sentence_cn, collocations, synonyms } = req.body;
    const db = readDatabase();

    const newId = db.corpus.length > 0 ? Math.max(...db.corpus.map(w => w.id)) + 1 : 1;
    const newWord = {
        id: newId,
        word,
        phonetic_uk: phonetic_uk || "",
        phonetic_us: phonetic_us || "",
        pos: pos || 'n.',
        category: category || "general",
        definition,
        sentence,
        sentence_cn,
        collocations: collocations || [],
        synonyms: synonyms || [],
        
        status: "new",
        easeFactor: 2.5,
        repetitions: 0,
        interval: 0,
        nextReviewDate: null
    };

    db.corpus.push(newWord);
    writeDatabase(db);

    res.json({ success: true, word: newWord });
});

// Increment Listening shadowed seconds
app.post('/api/session/listening', (req, res) => {
    const { seconds } = req.body;
    const db = readDatabase();
    const todayStr = getTodayString();
    const session = getOrCreateSession(db, todayStr);

    let secs = parseInt(seconds);
    if (!isNaN(secs) && secs > 0) {
        session.listeningSeconds = (session.listeningSeconds || 0) + secs;
        writeDatabase(db);
        return res.json({ success: true, session });
    }
    res.json({ success: false, session });
});

// Boot the Express Server
app.listen(PORT, '0.0.0.0', () => {
    console.log("======================================================");
    console.log("SYS-LEXICON v3.2.0 ACTIVE");
    console.log("------------------------------------------------------");
    console.log(`Local Access:   http://localhost:${PORT}`);
    console.log(`Database File:  ${DB_FILE}`);
    console.log("======================================================");
});
