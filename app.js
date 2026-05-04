if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(err => console.log("SW registration failed", err));
}

// Configuration
const MAX_RECORDINGS = 5; // For demo, limit to 5 most recent videos
let db;
let peer;
let localStream;
let currentCall;
let mediaRecorder;
let reconnectInterval;
let lastRemoteId; // Store for auto-reconnect
let recordedChunks = [];
let isCameraUnit = false;
let currentFacingMode = 'user'; // 'user' (front) or 'environment' (rear)

// Initialize IndexedDB
const initDB = () => {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open("MonitorDB", 2); // Version bump for new store
        request.onupgradeneeded = (e) => {
            db = e.target.result;
            if (!db.objectStoreNames.contains("recordings")) {
                db.createObjectStore("recordings", { keyPath: "id", autoIncrement: true });
            }
            if (!db.objectStoreNames.contains("screenshots")) {
                db.createObjectStore("screenshots", { keyPath: "id", autoIncrement: true });
            }
        };
        request.onsuccess = (e) => {
            db = e.target.result;
            resolve(db);
        };
        request.onerror = (e) => reject(e);
    });
};

let lastFrameData = null;
let motionSensitivity = 20; // Lower is more sensitive
let isMotionDetectionEnabled = true;

// UI Elements
const els = {
    localVideo: document.getElementById('localVideo'),
    remoteVideo: document.getElementById('remoteVideo'),
    myIdDisplay: document.getElementById('myIdDisplay'),
    roomStatus: document.getElementById('roomStatus'),
    roleSelector: document.getElementById('roleSelector'),
    cameraControls: document.getElementById('cameraControls'),
    viewerControls: document.getElementById('viewerControls'),
    shareId: document.getElementById('shareId'),
    remoteIdInput: document.getElementById('remoteIdInput'),
    connectBtn: document.getElementById('connectBtn'),
    toggleCamera: document.getElementById('toggleCamera'),
    toggleMic: document.getElementById('toggleMic'),
    recordingsList: document.getElementById('recordingsList'),
    storageInfo: document.getElementById('storageInfo'),
    recordingIndicator: document.getElementById('recordingIndicator'),
    videoModal: document.getElementById('videoModal'),
    playbackVideo: document.getElementById('playbackVideo'),
    closeModal: document.getElementById('closeModal'),
    copyId: document.getElementById('copyId')
};

// --- Core Functions ---

const startStream = async (facingMode = 'user') => {
    try {
        if (localStream) {
            localStream.getTracks().forEach(track => track.stop());
        }
        localStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: facingMode },
            audio: true
        });
        els.localVideo.srcObject = localStream;
        return localStream;
    } catch (err) {
        console.error("Error accessing camera:", err);
        alert("Camera access denied or unavailable.");
    }
};

const initPeer = (id = null) => {
    peer = new Peer(id);

    peer.on('open', (id) => {
        els.myIdDisplay.textContent = `ID: ${id}`;
        if (isCameraUnit) els.shareId.textContent = id;
    });

    peer.on('call', (call) => {
        console.log("Incoming call...");
        call.answer(localStream);
        handleCall(call);
    });

    peer.on('error', (err) => {
        console.error("Peer error:", err);
        els.roomStatus.textContent = "Error: " + err.type;
    });
};

const handleCall = (call) => {
    currentCall = call;
    els.roomStatus.textContent = "Connected";
    els.roomStatus.style.background = "rgba(34, 197, 94, 0.6)"; // Green
    
    if (reconnectInterval) {
        clearInterval(reconnectInterval);
        reconnectInterval = null;
    }

    call.on('stream', (remoteStream) => {
        els.remoteVideo.srcObject = remoteStream;
    });

    call.on('close', () => {
        handleDisconnect();
    });

    call.on('error', (err) => {
        console.error("Call error:", err);
        handleDisconnect();
    });
};

const handleDisconnect = () => {
    els.roomStatus.textContent = "Reconnecting...";
    els.roomStatus.style.background = "rgba(244, 63, 94, 0.6)"; // Red
    els.remoteVideo.srcObject = null;
    
    // Only viewers should attempt to auto-reconnect
    if (!isCameraUnit && lastRemoteId && !reconnectInterval) {
        reconnectInterval = setInterval(async () => {
            console.log("Attempting to auto-reconnect...");
            try {
                const stream = await startStream();
                const call = peer.call(lastRemoteId, stream);
                handleCall(call);
            } catch (err) {
                console.log("Reconnect attempt failed, retrying...");
            }
        }, 5000); // Try every 5 seconds
    }
};

// --- Motion Detection ---

const checkMotion = () => {
    if (!isCameraUnit || !isMotionDetectionEnabled || !localStream) return;

    const video = els.localVideo;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    
    canvas.width = 64; // Low res for performance
    canvas.height = 64;
    
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const currentFrameData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;

    if (lastFrameData) {
        let diff = 0;
        for (let i = 0; i < currentFrameData.length; i += 4) {
            const rDiff = Math.abs(currentFrameData[i] - lastFrameData[i]);
            const gDiff = Math.abs(currentFrameData[i+1] - lastFrameData[i+1]);
            const bDiff = Math.abs(currentFrameData[i+2] - lastFrameData[i+2]);
            if (rDiff + gDiff + bDiff > 100) diff++;
        }

        const motionPercent = (diff / (canvas.width * canvas.height)) * 100;
        if (motionPercent > motionSensitivity) {
            console.log("Motion detected!", motionPercent);
            takeScreenshot("Motion Detected");
            // Throttle detection after a hit
            isMotionDetectionEnabled = false;
            setTimeout(() => isMotionDetectionEnabled = true, 5000); 
        }
    }
    
    lastFrameData = currentFrameData;
    requestAnimationFrame(checkMotion);
};

const takeScreenshot = (reason = "Manual") => {
    const video = els.localVideo;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0);
    
    canvas.toBlob(async (blob) => {
        const screenshot = {
            timestamp: new Date().toISOString(),
            data: blob,
            reason: reason
        };

        const tx = db.transaction("screenshots", "readwrite");
        const store = tx.objectStore("screenshots");
        store.add(screenshot);
        tx.oncomplete = () => {
            console.log("Screenshot saved.");
            renderScreenshots();
        };
    }, 'image/jpeg');
};

const renderScreenshots = async () => {
    const tx = db.transaction("screenshots", "readonly");
    const store = tx.objectStore("screenshots");
    const request = store.getAll();

    request.onsuccess = () => {
        const screenshots = request.result.reverse().slice(0, 10); // Keep last 10
        const container = document.getElementById('screenshotsList');
        if (!container) return;

        if (screenshots.length === 0) {
            container.innerHTML = '<p class="empty-msg">No screenshots yet.</p>';
            return;
        }

        container.innerHTML = screenshots.map(s => `
            <div class="screenshot-card" onclick="viewImage('${URL.createObjectURL(s.data)}')">
                <img src="${URL.createObjectURL(s.data)}">
                <div class="sc-info">
                    <span>${s.reason}</span>
                    <small>${new Date(s.timestamp).toLocaleTimeString()}</small>
                </div>
            </div>
        `).join('');
    };
};

window.viewImage = (url) => {
    const win = window.open();
    win.document.write(`<img src="${url}" style="width:100%">`);
};

// --- Recording Logic ---

const startRecording = () => {
    if (!localStream) return;
    
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(localStream, { mimeType: 'video/webm' });
    
    mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordedChunks.push(e.data);
    };

    mediaRecorder.onstop = saveRecording;

    mediaRecorder.start();
    els.recordingIndicator.classList.remove('hidden');
    console.log("Recording started...");

    // Auto-stop after 1 minute for demo purposes, or handle manually
    // setTimeout(() => stopRecording(), 60000); 
};

const stopRecording = () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
        els.recordingIndicator.classList.add('hidden');
    }
};

const saveRecording = async () => {
    const blob = new Blob(recordedChunks, { type: 'video/webm' });
    const recording = {
        timestamp: new Date().toISOString(),
        data: blob,
        name: `Monitor_${new Date().toLocaleTimeString()}`
    };

    const tx = db.transaction("recordings", "readwrite");
    const store = tx.objectStore("recordings");
    store.add(recording);

    tx.oncomplete = () => {
        console.log("Recording saved.");
        cleanupOldRecordings();
        renderRecordings();
    };
};

const cleanupOldRecordings = async () => {
    const tx = db.transaction("recordings", "readwrite");
    const store = tx.objectStore("recordings");
    const request = store.getAllKeys();

    request.onsuccess = () => {
        const keys = request.result;
        if (keys.length > MAX_RECORDINGS) {
            const keysToDelete = keys.slice(0, keys.length - MAX_RECORDINGS);
            keysToDelete.forEach(key => store.delete(key));
            console.log(`Deleted ${keysToDelete.length} old recordings.`);
        }
    };
};

const renderRecordings = async () => {
    const tx = db.transaction("recordings", "readonly");
    const store = tx.objectStore("recordings");
    const request = store.getAll();

    request.onsuccess = () => {
        const recordings = request.result.reverse(); // Newest first
        els.storageInfo.textContent = `${recordings.length} videos`;
        
        if (recordings.length === 0) {
            els.recordingsList.innerHTML = '<p class="empty-msg">No recordings found.</p>';
            return;
        }

        els.recordingsList.innerHTML = recordings.map(rec => `
            <div class="recording-item">
                <div class="rec-info">
                    <h4>${rec.name}</h4>
                    <span>${new Date(rec.timestamp).toLocaleString()}</span>
                </div>
                <button class="play-btn" onclick="playVideo(${rec.id})">Play</button>
            </div>
        `).join('');
    };
};

window.playVideo = (id) => {
    const tx = db.transaction("recordings", "readonly");
    const store = tx.objectStore("recordings");
    const request = store.get(id);

    request.onsuccess = () => {
        const rec = request.result;
        const url = URL.createObjectURL(rec.data);
        els.playbackVideo.src = url;
        els.videoModal.classList.remove('hidden');
        els.playbackVideo.play();
    };
};

// --- Event Listeners ---

document.getElementById('setAsCamera').onclick = async () => {
    isCameraUnit = true;
    els.roleSelector.classList.add('hidden');
    els.cameraControls.classList.remove('hidden');
    await startStream();
    initPeer();
    checkMotion();
    
    // Start auto-recording loop
    setInterval(() => {
        if (document.getElementById('autoRecordToggle').checked) {
            if (mediaRecorder && mediaRecorder.state === 'recording') {
                stopRecording();
                setTimeout(startRecording, 1000);
            } else {
                startRecording();
            }
        }
    }, 30000); // 30 second clips for demo
};

document.getElementById('setAsViewer').onclick = () => {
    isCameraUnit = false;
    els.roleSelector.classList.add('hidden');
    els.viewerControls.classList.remove('hidden');
    initPeer();
};

els.connectBtn.onclick = async () => {
    const remoteId = els.remoteIdInput.value.trim();
    if (!remoteId) return alert("Enter Camera ID");
    
    lastRemoteId = remoteId; // Save for reconnection
    els.roomStatus.textContent = "Connecting...";
    const stream = await startStream();
    const call = peer.call(remoteId, stream);
    handleCall(call);
};

els.toggleCamera.onclick = async () => {
    currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';
    const stream = await startStream(currentFacingMode);
    
    // Update active call if exists
    if (currentCall && currentCall.peerConnection) {
        const videoTrack = stream.getVideoTracks()[0];
        const sender = currentCall.peerConnection.getSenders().find(s => s.track.kind === 'video');
        if (sender) sender.replaceTrack(videoTrack);
    }
};

els.toggleMic.onclick = () => {
    if (localStream) {
        const audioTrack = localStream.getAudioTracks()[0];
        audioTrack.enabled = !audioTrack.enabled;
        els.toggleMic.style.color = audioTrack.enabled ? 'white' : 'var(--accent)';
    }
};

els.closeModal.onclick = () => {
    els.videoModal.classList.add('hidden');
    els.playbackVideo.pause();
    els.playbackVideo.src = "";
};

els.copyId.onclick = () => {
    navigator.clipboard.writeText(els.shareId.textContent);
    els.copyId.textContent = "Copied!";
    setTimeout(() => els.copyId.textContent = "Copy", 2000);
};

// Initialize
initDB().then(() => {
    renderRecordings();
    renderScreenshots();
});
