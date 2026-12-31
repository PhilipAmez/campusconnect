import { supabase } from './js/supabaseClient.js';

// membership.js is imported lazily so that if it's ever missing or
// unreachable, this entire page (and the live class) doesn't fail to load
// at all — it instead fails closed on just the entitlement check, the same
// way the lecturer dashboard's gated sections do.
let _membershipModPromise = null;
function loadMembership() {
  if (!_membershipModPromise) {
    _membershipModPromise = import('./js/membership.js').catch((err) => {
      console.error('livemeeting.js: membership.js failed to load — gating fails closed:', err);
      return null;
    });
  }
  return _membershipModPromise;
}
async function canAccess(feature, opts) {
  const mod = await loadMembership();
  if (!mod) return false;
  return mod.canAccess(feature, opts);
}

    // Lecturers land here from the "Live Class" action on their My Course
    // Groups cards (lecturer-groups.js), which tags the URL with
    // ?from=lecturer. Every exit path that would otherwise send the user to
    // the student-facing dashboard.html should instead return them to the
    // lecturer dashboard's Course Groups section, with their group briefly
    // highlighted so it's obvious which one they just left.
    function exitDestination(pulse = true) {
      const params = new URLSearchParams(window.location.search);
      const fromLecturer = params.get('from') === 'lecturer';
      const gid = params.get('groupId');
      if (fromLecturer) {
        return `lecturer-dashboard.html?section=groups${pulse && gid ? `&pulseGroup=${encodeURIComponent(gid)}` : ''}`;
      }
      // "Back" always returns a student to the group chat they came from —
      // not a generic dashboard. Going to the dashboard is now a separate,
      // explicit action (the Home button in the top bar), so this is never
      // ambiguous about where "back" leads. Falls back to the dashboard
      // only when there's genuinely no group to go back to (e.g. a bad or
      // missing link).
      return gid ? `chatroom.html?groupId=${encodeURIComponent(gid)}` : 'dashboard.html';
    }
    window.exitDestination = exitDestination;

    // Separate from exitDestination() (which answers "where does BACK go"):
    // this is the explicit Home action, always the user's own dashboard.
    function homeDestination() {
      const params = new URLSearchParams(window.location.search);
      return params.get('from') === 'lecturer' ? 'lecturer-dashboard.html' : 'dashboard.html';
    }
    window.homeDestination = homeDestination;

    // ============= STATE MANAGEMENT =============
    const state = {
      isMicOn: false,
      isCameraOn: false,
      isRecording: false,
      mediaRecorder: null,
      recordedChunks: [],
      recordingStream: null,
      captionsEnabled: false,
      speechRecognition: null,
      isHandRaised: false,
      isScreenSharing: false,
      isPresentationMode: false,
      isWhiteboardActive: false,
      isHost: false,
      currentUser: null,
      isAuthenticated: false,
      hostId: null,
      hostName: null,
      students: [],
      attendance: [],
      screenShareRequests: [],
      activeScreenSharer: null,
      activeSpeaker: null,
      currentWhiteboardTool: 'pen',
      drawing: false,
      lastX: 0,
      lastY: 0,
      drawingCommands: [],
      classTitle: 'PeerLoom Live Session',
      aiApiKey: null,
      desktopChatInputVisible: false,
      chatUnreadCount: 0,
      renderedMessageIds: new Set(),
      isMobile: window.innerWidth <= 768,
      agoraAppId: '6f87382c37b444d2806c74bb889a598f',
      client: null,
      localAudioTrack: null,
      localVideoTrack: null,
      localScreenTrack: null,
      selectedMicId: null,
      selectedCamId: null,
      remoteUsers: {},
      waitingStudents: [],
      isBlurEnabled: false,
      canPresent: false,
      allMuted: false,
      allCamerasDisabled: false,
      spotlightUserId: null,
      raisedHands: new Map(),
      currentPresenter: null,
      mediaControlLocked: false,
      cameraControlLocked: false,
      listenOnlyMode: true,
      forceListenOnly: true,
      promotedSpeakers: new Set(),
      renderedVideoTiles: new Set(),
      hardMuteLock: false,
      hardCameraLock: false,
      spotlightImmune: true,
      isIntentionalLeave: false,
      isRejoining: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      tileLocks: new Map(),
      leaveTimers: new Map(),
      joinedOnce: false,
      mediaRequests: [],
      whiteboardState: [],
      whiteboardLocked: false,
      currentSpeaker: null,
      speakersTimeout: null,
      aiReady: false,
      whiteboardOwnerId: null,
      screenShareApproved: false
    };

    // ============= DOM ELEMENTS =============
    const timerEl = document.getElementById('timer');
    const chatDrawer = document.getElementById('chat-drawer');
    const chatDesktopInput = document.getElementById('chat-desktop-input');
    const chatDrawerInput = document.getElementById('chat-drawer-message-input');
    const desktopSendBtn = document.getElementById('desktop-send-btn');
    const drawerSendBtn = document.getElementById('chat-drawer-send-btn');
    const desktopAttachBtn = document.getElementById('desktop-attach-btn');
    const desktopEmojiBtn = document.getElementById('desktop-emoji-btn');
    const drawerAttachBtn = document.getElementById('drawer-attach-btn');
    const drawerEmojiBtn = document.getElementById('drawer-emoji-btn');
    const emojiPickerDesktop = document.getElementById('emoji-picker-desktop');
    const emojiPickerDrawer = document.getElementById('emoji-picker-drawer');
    const chatUnreadBadge = document.getElementById('chat-unread-badge');
    const chatEmptyState = document.getElementById('chat-empty-state');
    const chatJumpLatest = document.getElementById('chat-jump-latest');
    const chatJumpLatestCount = document.getElementById('chat-jump-latest-count');
    const aiPanel = document.getElementById('ai-panel');
    const aiLoading = document.getElementById('ai-loading');
    const whiteboardOverlay = document.getElementById('whiteboard-overlay');
    const whiteboardCanvas = document.getElementById('whiteboard-canvas');
    const whiteboardTools = document.getElementById('whiteboard-tools');
    const screenShareModal = document.getElementById('screen-share-modal');
    const attendanceModal = document.getElementById('attendance-modal');
    const waitingRoomModal = document.getElementById('waiting-room-modal');
    const hostTools = document.getElementById('host-tools');
    const hostToolsToggle = document.getElementById('host-tools-toggle');
    if (hostToolsToggle && hostTools) {
      hostToolsToggle.addEventListener('click', () => {
        const isOpen = hostTools.classList.toggle('mobile-open');
        hostToolsToggle.setAttribute('aria-expanded', String(isOpen));
        hostToolsToggle.classList.toggle('is-open', isOpen);
      });
      // Closing after picking an action keeps the panel from just sitting
      // open over the video feed on a small screen.
      // tap anywhere else to close the menu
      document.addEventListener('pointerdown', (e) => {
        if (!hostTools.classList.contains('mobile-open')) return;
        if (e.target.closest('#host-tools') || e.target.closest('#host-tools-toggle')) return;
        hostTools.classList.remove('mobile-open');
        hostToolsToggle.setAttribute('aria-expanded', 'false');
        hostToolsToggle.classList.remove('is-open');
      });
      hostTools.addEventListener('click', (e) => {
        if (e.target.closest('.tool-btn') && hostTools.classList.contains('mobile-open')) {
          hostTools.classList.remove('mobile-open');
          hostToolsToggle.setAttribute('aria-expanded', 'false');
          hostToolsToggle.classList.remove('is-open');
        }
      });
    }
    const hostNameEl = document.getElementById('host-name');
    const classTitleEl = document.getElementById('class-title');
    const desktopChatInput = document.getElementById('chat-input-desktop');
    const ctx = whiteboardCanvas.getContext('2d');
    const loadingOverlay = document.getElementById('loading-overlay');
    const loadingStatus = document.getElementById('loading-status');

    // ============= MEDIA ACCESS WITH RETRY FOR WEBVIEW =============
    // ============= DISPLAY NAME HELPER =============
    // Supabase Auth's user_metadata only ever stores firstName/lastName
    // separately (see signup.html) — it never contains a full_name field
    // at all, so every `user_metadata.firstName || user_metadata.full_name`
    // fallback in this file was reaching for something that never existed,
    // and silently resolving to first-name-only every single time. This
    // combines firstName + lastName properly, which is what attendance and
    // every name label in this file actually need.
    function getUserDisplayName(user, fallback = 'User') {
      const meta = user?.user_metadata || {};
      const first = meta.firstName || meta.first_name || '';
      const last = meta.lastName || meta.last_name || '';
      const combined = `${first} ${last}`.trim();
      return combined || meta.full_name || first || fallback;
    }

    async function requestMediaWithRetry(maxRetries = 2, delay = 500) {
      let lastError;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const tracks = await AgoraRTC.createMicrophoneAndCameraTracks();
          return tracks;
        } catch (error) {
          lastError = error;
          // Retry only on permission or device errors that might resolve after a delay
          if (error.name === 'NotAllowedError' || error.name === 'NotReadableError') {
            if (attempt < maxRetries) {
              await new Promise(resolve => setTimeout(resolve, delay));
              continue;
            }
          }
          throw error;
        }
      }
      throw lastError;
    }

    // ============= AGORA HOST/AUDIENCE PROMOTION (scaling) =============
    // In "live" broadcast mode (see createClient above), only members with
    // the "host" role may publish audio/video at all — "audience" members
    // are pure, low-cost viewers. Students join as audience by default now,
    // and only get promoted to "host" for as long as they're actually
    // unmuted, then demoted back. This is the standard Agora pattern for
    // interactive large-scale live classes, and it's what actually allows
    // the channel to hold thousands of students instead of being capped by
    // everyone counting as a publisher.
    let studentTracksReady = false;

    async function ensureCanPublish(need) {
      if (state.isHost) return true; // host is already the "host" role and always has tracks
      try {
        let micErr = null, camErr = null;
        // Create only the devices we don't already hold (the join screen may
        // have opened one or both), so a camera is never opened twice.
        const wantMic = need === 'mic' || (!need && !!state.isMicOn);
        const wantCam = need === 'cam' || (!need && !!state.isCameraOn);
        if (!state.localAudioTrack && wantMic) {
          try { state.localAudioTrack = await AgoraRTC.createMicrophoneAudioTrack(state.selectedMicId ? { microphoneId: state.selectedMicId } : {}); }
          catch (e) { micErr = e; }
        }
        if (!state.localVideoTrack && wantCam) {
          try { state.localVideoTrack = await AgoraRTC.createCameraVideoTrack(state.selectedCamId ? { cameraId: state.selectedCamId } : {}); }
          catch (e) { camErr = e; }
        }
        if (need === 'mic' && !state.localAudioTrack) throw (micErr || new Error('no microphone'));
        if (need === 'cam' && !state.localVideoTrack) throw (camErr || new Error('no camera'));
        if (!state.localAudioTrack && !state.localVideoTrack) throw (camErr || micErr || new Error('no devices'));
        studentTracksReady = true;
        await state.client.setClientRole("host");
        const already = state.client.localTracks || [];
        const toPublish = [state.localAudioTrack, state.localVideoTrack].filter(t => t && !already.includes(t));
        if (toPublish.length) await state.client.publish(toPublish);
        if (state.localAudioTrack) await state.localAudioTrack.setEnabled(!!state.isMicOn);
        if (state.localVideoTrack) await state.localVideoTrack.setEnabled(!!state.isCameraOn);
        return true;
      } catch (err) {
        console.error("Failed to promote to publisher role:", err);
        const what = need === 'mic' ? 'microphone' : need === 'cam' ? 'camera' : 'camera/microphone';
        showNotification(`Could not access your ${what}. Check your browser's permission for this site.`, "error");
        return false;
      }
    }

    async function revertToAudienceIfMuted() {
      if (state.isHost) return;
      if (state.isMicOn || state.isCameraOn) return; // still using at least one — stay promoted
      try {
        if (state.localAudioTrack || state.localVideoTrack) {
          await state.client.unpublish([state.localAudioTrack, state.localVideoTrack].filter(Boolean));
        }
        await state.client.setClientRole("audience");
      } catch (err) {
        console.error("Failed to demote back to audience role:", err);
      }
    }

    // ============= PEERPAL AI (same backend as chatroom.html) =============
    // This used to call a separate /api/chat route backed by OpenAI — a
    // completely different AI, with a different personality, from the one
    // students already know from chatroom.html. Now it calls the exact
    // same /api/peerpal endpoint (Gemini, run by Peerloom Technologies
    // Limited) so "PeerPal AI" actually means the same assistant
    // everywhere in the product, not two unrelated ones sharing a name.
    async function callOpenAI(prompt) {
      try {
        showAILoading();
        
        const { data: { session: aiSession } } = await supabase.auth.getSession();
        const response = await fetch('/api/peerpal', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json', 'Authorization': `Bearer ${aiSession?.access_token ?? ''}` },
          body: JSON.stringify({
            message: prompt
          })
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        hideAILoading();
        
        if (data.reply) {
          return data.reply;
        } else {
          throw new Error('Invalid response format from AI');
        }
      } catch (error) {
        console.error('PeerPal AI Error:', error);
        hideAILoading();
        
        // Provide fallback responses if API call fails
        return "I've processed your request. The information is now available in an organized format.";
      }
    }

    function showAILoading() {
      aiLoading.style.display = 'block';
    }

    function hideAILoading() {
      aiLoading.style.display = 'none';
    }

    // ============= ATTENDANCE SYSTEM =============
    function updateAttendance(student) {
      const existingEntry = state.attendance.find(s => s.id === student.id);
      if (!existingEntry) {
        state.attendance.push({
          ...student,
          joinTime: new Date().toLocaleTimeString(),
          joinDate: new Date().toLocaleDateString(),
          duration: 0
        });
      }
      updateParticipantCount();
    }

    function updateParticipantCount() {
      const r = state._rs;
      const count = (r && r.live && r.map.size) ? r.map.size : state.attendance.length + 1;
      const el = document.getElementById('participant-count');
      if (el) el.textContent = count;
    }

    function takeAttendance() {
      if (!state.isHost) {
        showNotification('Only host can take attendance', 'info');
        return;
      }

      // This used to send the attendance list to the AI and ask it to
      // "generate" a report from it — pointless, since the data is
      // already exact and complete straight from the database. When the
      // AI call failed (or was slow), the card showed a generic fallback
      // sentence instead of the actual attendance. Now it's just the real
      // data, formatted directly, with no AI involved at all.
      const attendanceData = [
        { name: state.currentUser?.name || 'Host', role: 'Host', joinTime: new Date().toLocaleTimeString() },
        ...state.attendance.map(s => ({ name: s.name, role: 'Student', joinTime: s.joinTime }))
      ];

      const summaryText = `${attendanceData.length} attendee${attendanceData.length === 1 ? '' : 's'} present.\n\n`
        + attendanceData.map(a => `\u2022 ${a.name} (${a.role}) \u2014 joined ${a.joinTime}`).join('\n');

      const messagesContainer = document.getElementById('chat-messages');
      const card = createAICard(
        'attendance',
        'Attendance',
        `${attendanceData.length} attendee${attendanceData.length === 1 ? '' : 's'} recorded`,
        summaryText,
        [
          { text: 'Download PDF', icon: 'file-pdf', primary: true, onclick: 'exportAttendance()' }
        ]
      );

      messagesContainer.appendChild(card);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;

      updateAttendanceModal();
      attendanceModal.style.display = 'flex';
    }

    function updateAttendanceModal() {
      const listContainer = document.getElementById('attendance-list');
      listContainer.innerHTML = '';
      
      const hostItem = document.createElement('div');
      hostItem.className = 'attendance-item';
      hostItem.innerHTML = `
        <div>
          <strong>${state.currentUser?.name || 'Host'}</strong>
          <div style="font-size: 12px; opacity: 0.7;">Host • Joined: ${new Date().toLocaleTimeString()}</div>
        </div>
        <div style="color: var(--accent-green); font-weight: 600;">HOST</div>
      `;
      listContainer.appendChild(hostItem);
      
      state.attendance.forEach(student => {
        const item = document.createElement('div');
        item.className = 'attendance-item';
        
        let actionHtml = '<div style="color: var(--accent-green);">✓ Present</div>';
        if (state.isHost) {
          actionHtml = `
            <button onclick="removeStudent('${student.id}')" style="background: rgba(255,59,48,0.1); color: var(--red); border: 1px solid var(--red); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 4px;">
              <i class="fas fa-user-times"></i> Remove
            </button>
          `;
        }

        item.innerHTML = `
          <div>
            <strong>${student.name}</strong>
            <div style="font-size: 12px; opacity: 0.7;">Joined: ${student.joinTime}</div>
          </div>
          ${actionHtml}
        `;
        listContainer.appendChild(item);
      });
    }

    async function exportAttendance() {
      if (!state.isHost) {
        showNotification('Only host can export attendance', 'info');
        return;
      }

      try {
        showNotification('Generating attendance report\u2026', 'info');
        await loadJsPDF();
        await loadJsPDFAutoTable();
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF();
        const pageWidth = doc.internal.pageSize.getWidth();
        const pageHeight = doc.internal.pageSize.getHeight();
        const ACCENT = [151, 117, 250];

        // ── Gather cover-page details ──
        let institution = '';
        let adminNames = [];
        try {
          const { data: hostProfile } = await supabase
            .from('profiles')
            .select('institution, campus, custom_campus')
            .eq('id', state.hostId || state.currentUser.id)
            .maybeSingle();
          institution = hostProfile?.institution || hostProfile?.campus || hostProfile?.custom_campus || '';
        } catch (e) { /* best-effort — cover page still works without it */ }

        const gid = new URLSearchParams(window.location.search).get('groupId');
        if (gid) {
          try {
            const { data: admins } = await supabase
              .from('group_members')
              .select('user_id, profiles(full_name, username)')
              .eq('group_id', gid)
              .eq('role', 'admin');
            adminNames = (admins || [])
              .map(a => a.profiles?.full_name || a.profiles?.username)
              .filter(Boolean);
          } catch (e) { /* best-effort */ }
        }

        const lecturerName = state.hostName || state.currentUser?.name || 'Lecturer';
        const attendees = [
          { name: state.currentUser?.name || 'Host', role: 'Host', time: new Date().toLocaleTimeString() },
          ...state.attendance.map(s => ({ name: s.name, role: 'Student', time: s.joinTime }))
        ];

        // ── Cover page ──
        doc.setFillColor(20, 16, 38);
        doc.rect(0, 0, pageWidth, pageHeight, 'F');
        doc.setFillColor(...ACCENT);
        doc.rect(0, 0, pageWidth, 6, 'F');

        doc.setTextColor(255, 255, 255);
        doc.setFontSize(12);
        doc.setFont(undefined, 'bold');
        doc.text('PEERLOOM', 20, 30);
        doc.setFontSize(9);
        doc.setFont(undefined, 'normal');
        doc.setTextColor(200, 190, 230);
        doc.text('Live Class Attendance Report', 20, 37);

        doc.setTextColor(255, 255, 255);
        doc.setFontSize(24);
        doc.setFont(undefined, 'bold');
        const titleLines = doc.splitTextToSize(state.classTitle || 'Live Class', pageWidth - 40);
        doc.text(titleLines, 20, 90);

        let coverY = 90 + titleLines.length * 10 + 20;
        doc.setFontSize(11);
        doc.setFont(undefined, 'normal');
        doc.setTextColor(190, 180, 220);

        const coverLine = (label, value) => {
          if (!value) return;
          doc.setFont(undefined, 'bold');
          doc.setTextColor(255, 255, 255);
          doc.text(label, 20, coverY);
          doc.setFont(undefined, 'normal');
          doc.setTextColor(190, 180, 220);
          doc.text(String(value), 70, coverY);
          coverY += 9;
        };

        coverLine('Institution:', institution);
        coverLine('Lecturer:', lecturerName);
        if (adminNames.length) coverLine('Admin(s):', adminNames.join(', '));
        coverLine('Date:', new Date().toLocaleDateString('en', { dateStyle: 'long' }));
        coverLine('Attendees:', `${attendees.length}`);

        doc.setFontSize(8);
        doc.setTextColor(150, 140, 180);
        doc.text(`\u00A9 ${new Date().getFullYear()} Peerloom Technologies Limited. All rights reserved.`, 20, pageHeight - 15);

        // ── Attendee table (new page, normal styling) ──
        doc.addPage();
        doc.setTextColor(20, 16, 38);
        doc.setFontSize(15);
        doc.setFont(undefined, 'bold');
        doc.text('Attendance Record', 14, 20);

        doc.autoTable({
          startY: 28,
          margin: { top: 24, bottom: 22 },
          head: [['Name', 'Role', 'Time Joined', 'Status']],
          body: attendees.map(a => [a.name, a.role, a.time, 'Present']),
          theme: 'striped',
          headStyles: { fillColor: ACCENT, textColor: 255, fontStyle: 'bold' },
          styles: { fontSize: 10, cellPadding: 4 },
          didDrawPage: () => {
            const pw = doc.internal.pageSize.getWidth();
            const ph = doc.internal.pageSize.getHeight();
            doc.setDrawColor(220);
            doc.line(14, ph - 16, pw - 14, ph - 16);
            doc.setFontSize(8);
            doc.setTextColor(140);
            doc.text(`\u00A9 ${new Date().getFullYear()} Peerloom Technologies Limited. All rights reserved.`, 14, ph - 10);
            doc.text(`Page ${doc.internal.getCurrentPageInfo().pageNumber} of ${doc.internal.getNumberOfPages()}`, pw - 14, ph - 10, { align: 'right' });
          }
        });

        doc.save(`attendance-${(state.classTitle || 'class').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${new Date().toISOString().split('T')[0]}.pdf`);
        showNotification('Attendance report downloaded', 'download');
      } catch (err) {
        console.error('Attendance PDF export failed:', err);
        showNotification('Could not generate the report. Please try again.', 'error');
      }
    }


    function closeAttendanceModal() {
      attendanceModal.style.display = 'none';
    }

    // ============= TIMER =============
    let seconds = 0;
    const timerInterval = setInterval(() => {
      seconds++;
      const h = String(Math.floor(seconds / 3600)).padStart(2, '0');
      const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
      const s = String(seconds % 60).padStart(2, '0');
      timerEl.textContent = `${h}:${m}:${s}`;
    }, 1000);

    // ============= ACTIVE SPEAKER ROTATION =============
    function rotateActiveSpeaker() {
      if (state.spotlightUserId || state.spotlightImmune) return;
      
      const tiles = document.querySelectorAll('.video-tile');
      tiles.forEach(tile => tile.classList.remove('active-speaker'));
      
      if (state.students.length > 0) {
        const randomIndex = Math.floor(Math.random() * state.students.length);
        const studentTile = Array.from(tiles).find(tile => 
          tile.querySelector('.name-tag')?.textContent.includes(state.students[randomIndex].name)
        );
        
        if (studentTile) {
          studentTile.classList.add('active-speaker');
          state.activeSpeaker = state.students[randomIndex].id;
        }
      }
    }

    setInterval(rotateActiveSpeaker, 5000 + Math.random() * 5000);

    // ============= WHITEBOARD BATCH SYNC =============
    setInterval(() => {
      if (state.drawingCommands.length > 0 && state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'whiteboard-batch',
          payload: { 
            commands: state.drawingCommands,
            userId: state.currentUser.id 
          }
        }).catch(err => console.log('Whiteboard batch sync:', err));
        state.drawingCommands = [];
      }
    }, 100);

    // ============= CONTROL BAR BUTTONS =============
    const buttons = document.querySelectorAll('#control-bar .ctrl-btn');

    buttons.forEach((btn) => {
      const action = btn.dataset.action;
      
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleButtonAction(action, btn);
      });
      
      btn.addEventListener('touchstart', (e) => {
        e.preventDefault();
        handleButtonAction(action, btn);
      }, { passive: false });
    });

    async function handleButtonAction(action, btn) {
      if (!action || !btn) return;
      
      // TRUE LECTURER AUTHORITY: Hard check role for host-only actions
      const hostOnlyActions = ['record', 'attendance'];
      if (hostOnlyActions.includes(action) && !state.isHost) {
        showNotification('Only host can perform this action', 'info');
        return;
      }
      
      // Check media control locks for non-host users
      if (!state.isHost) {
        // HARD MUTE LOCK: Students cannot unmute when lock is active
        if (action === 'mic' && (state.mediaControlLocked || state.hardMuteLock)) {
          showNotification('Microphone is locked by host', 'info');
          sendMediaRequest('mic');
          return;
        }
        
        // HARD CAMERA LOCK: Students cannot enable cameras when lock is active
        if (action === 'cam' && (state.cameraControlLocked || state.hardCameraLock)) {
          showNotification('Camera is locked by host', 'info');
          sendMediaRequest('cam');
          return;
        }
        
        // TRUE 10,000 USER LOCKDOWN: Check if user is in listen-only mode
        if ((action === 'mic' || action === 'cam') && state.forceListenOnly && !state.promotedSpeakers.has(state.currentUser.id)) {
          showNotification('You are in listen-only mode. Ask host for permission to speak.', 'info');
          sendMediaRequest(action);
          return;
        }
      }
      
      const toggleButtons = ['mic', 'cam', 'hand', 'record'];
      
      if (toggleButtons.includes(action)) {
        btn.classList.toggle('active');
      } else {
        buttons.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
      }
      
      switch (action) {
        case 'mic': {
          const turningOn = !state.isMicOn;

          // HARD MUTE LOCK: Prevent unmute if locked
          if (turningOn && (state.mediaControlLocked || state.hardMuteLock) && !state.isHost) {
            showNotification('Microphone is locked by host', 'info');
            btn.classList.toggle('active'); // Revert UI change
            return;
          }

          // Students have no track/publish at all until the moment they
          // first try to unmute — promote to Agora's "host" role and
          // create tracks lazily right here.
          if (turningOn && !state.isHost) {
            const ok = await ensureCanPublish('mic');
            if (!ok) { btn.classList.toggle('active'); return; }
          }

          if (state.localAudioTrack) {
            state.isMicOn = turningOn;
            state.localAudioTrack.setEnabled(state.isMicOn).catch(err => {
              console.error('Mic error:', err);
              state.isMicOn = !state.isMicOn;
              showNotification('Microphone error - please try again', 'error');
            });
            
            // Update UI to match real state
            const micIcon = btn.querySelector('i, svg');
            if (micIcon) {
              if (state.isMicOn) {
                micIcon.classList.remove('fa-microphone-slash');
                micIcon.classList.add('fa-microphone');
              } else {
                micIcon.classList.remove('fa-microphone');
                micIcon.classList.add('fa-microphone-slash');
              }
            }

            // Live captions transcribe from whoever's mic is actually on —
            // this runs regardless of whether *this* viewer has captions
            // turned on, since someone else watching might have them on.
            if (state.isMicOn) {
              startSpeechRecognition();
            } else {
              stopSpeechRecognition();
            }
            
            // Broadcast mic state change to host
            if (!state.isHost && state.channel) {
              state.channel.send({
                type: 'broadcast',
                event: 'student-mic-change',
                payload: {
                  userId: state.currentUser.id,
                  isMicOn: state.isMicOn
                }
              });
            }

            if (!turningOn) revertToAudienceIfMuted();
          }
          showNotification(state.isMicOn ? 'Microphone ON' : 'Microphone OFF', 'mic');
          break;
        }
          
        case 'cam': {
          const camTurningOn = !state.isCameraOn;

          // HARD CAMERA LOCK: Prevent enabling if locked
          if (camTurningOn && (state.cameraControlLocked || state.hardCameraLock) && !state.isHost) {
            showNotification('Camera is locked by host', 'info');
            btn.classList.toggle('active'); // Revert UI change
            return;
          }

          if (camTurningOn && !state.isHost) {
            const ok = await ensureCanPublish('cam');
            if (!ok) { btn.classList.toggle('active'); return; }
          }

          if (state.localVideoTrack) {
            state.isCameraOn = camTurningOn;
            state.localVideoTrack.setEnabled(state.isCameraOn).catch(err => {
              console.error('Camera error:', err);
              state.isCameraOn = !state.isCameraOn;
              showNotification('Camera error - please try again', 'error');
            });
            
            // Update UI to match real state
            const camIcon = btn.querySelector('i');
            if (camIcon) {
              if (state.isCameraOn) {
                camIcon.classList.remove('fa-video-slash');
                camIcon.classList.add('fa-video');
              } else {
                camIcon.classList.remove('fa-video');
                camIcon.classList.add('fa-video-slash');
              }
            }
            
            // Toggle local video visibility to show/hide profile picture
            const localTile = document.getElementById(`tile-${state.currentUser.id}`);
            if (localTile) {
              const player = localTile.querySelector(`#player-${state.currentUser.id}`);
              if (player) player.style.opacity = state.isCameraOn ? '1' : '0';
            }
            
            // Broadcast camera state change to host
            if (state.channel) {
              state.channel.send({
                type: 'broadcast',
                event: 'cam-change',
                payload: {
                  userId: state.currentUser.id,
                  isCameraOn: state.isCameraOn
                }
              });
            }

            if (!camTurningOn) revertToAudienceIfMuted();
          }
          showNotification(state.isCameraOn ? 'Camera ON' : 'Camera OFF', 'camera');
          break;
        }
          
        case 'share':
          handleScreenShare();
          break;
          
        case 'record':
          if (!state.isHost) {
            showNotification('Only host can record', 'info');
            return;
          }
          toggleRecording(btn);
          break;
          
        case 'attendance':
          if (!state.isHost) {
            showNotification('Only host can view attendance', 'info');
            return;
          }
          takeAttendance();
          break;

        case 'captions':
          toggleCaptions(btn);
          break;
          
        case 'chat':
          toggleChatDrawer();
          break;
          
        case 'hand':
          toggleHandRaise(btn);
          break;
          
        case 'whiteboard':
          toggleWhiteboard();
          break;
          
        case 'blur':
          toggleBlurBackground(btn);
          break;

        case 'end':
          endCall();
          break;
      }
    }

    // ============= MEDIA REQUEST SYSTEM =============
    function sendMediaRequest(mediaType) {
      const gid = new URLSearchParams(window.location.search).get('groupId');
      if (!state.channel || !gid) return;
      
      state.channel.send({
        type: 'broadcast',
        event: 'media-request',
        payload: {
          roomId: gid,
          userId: state.currentUser.id,
          userName: state.currentUser.name,
          mediaType: mediaType
        }
      }).catch(err => console.log('Media request send error:', err));
    }

    // ============= HOST TOOLS BUTTON HIGHLIGHTING =============
    const hostToolButtons = document.querySelectorAll('#host-tools .tool-btn');
    
    hostToolButtons.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hostToolButtons.forEach(b => b.classList.remove('active'));
        if (!btn.id.includes('spotlight')) {
          btn.classList.add('active');
          setTimeout(() => {
            btn.classList.remove('active');
          }, 2000);
        }
      });
    });

    // ============= DESKTOP CHAT INPUT MANAGEMENT =============
    function showDesktopChatInput() {
      if (!state.isMobile) {
        desktopChatInput.classList.add('active');
        chatDesktopInput.focus();
        state.desktopChatInputVisible = true;
      }
    }

    function hideDesktopChatInput() {
      desktopChatInput.classList.remove('active');
      state.desktopChatInputVisible = false;
    }

    function toggleDesktopChatInput() {
      if (state.desktopChatInputVisible) {
        hideDesktopChatInput();
      } else {
        showDesktopChatInput();
      }
    }

    desktopChatInput.addEventListener('click', (e) => {
      if (e.target === desktopChatInput || e.target.closest('.chat-input-desktop-wrapper')) {
        chatDesktopInput.focus();
        showDesktopChatInput();
      }
    });

    // ============= PRESENTER MODE =============
    function enablePresenterMode(userId) {
      state.promotedSpeakers.add(userId);
      if (userId === state.currentUser?.id) {
        state.canPresent = true;
        state.forceListenOnly = false;
        document.body.classList.add('can-present');
        showNotification('You have been promoted to presenter', 'check');
        
        // Create and publish tracks if not already done
        if (state.client && !state.localAudioTrack && !state.localVideoTrack) {
          requestMediaWithRetry(2, 500).then(([audioTrack, videoTrack]) => {
            state.localAudioTrack = audioTrack;
            state.localVideoTrack = videoTrack;
            state.localAudioTrack.setEnabled(false);
            state.localVideoTrack.setEnabled(false);
            state.client.publish([audioTrack, videoTrack]);
            
            // Create video tile for self
            const container = document.getElementById('video-container');
            const localPlayerDiv = createVideoTile(state.currentUser.id, state.currentUser.name + " (You)", true, state.currentUser.photo);
            if (localPlayerDiv) {
              container.appendChild(localPlayerDiv);
              state.localVideoTrack.play(`player-${state.currentUser.id}`);
              const player = localPlayerDiv.querySelector(`#player-${state.currentUser.id}`);
              if (player) player.style.opacity = state.isCameraOn ? '1' : '0';
            }
          }).catch(err => {
            console.error('Failed to get media for presenter:', err);
            showNotification('Could not access camera/microphone', 'error');
          });
        }
      }
    }

    function disablePresenterMode(userId) {
      state.promotedSpeakers.delete(userId);
      if (userId === state.currentUser?.id) {
        state.canPresent = false;
        state.forceListenOnly = true;
        document.body.classList.remove('can-present');
        showNotification('Presenter access revoked', 'info');
        
        // Unpublish tracks
        if (state.client && state.localAudioTrack && state.localVideoTrack) {
          state.client.unpublish([state.localAudioTrack, state.localVideoTrack]);
        }
      }
    }

    // ============= SCREEN SHARING HELPERS =============
    function isIOS() {
      return /iP(hone|od|ad)/.test(navigator.userAgent) && !window.MSStream;
    }

    function isScreenShareSupportedByBrowser() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
    }

    // ============= SCREEN SHARING =============
    function handleScreenShare() {
      // SINGLE PRESENTER ENFORCEMENT: Check if someone is already sharing
      if (state.currentPresenter && state.currentPresenter !== state.currentUser.id) {
        showNotification('Someone is already sharing their screen', 'info');
        return;
      }
      
      // SCREEN SHARE support: Show detailed warning when browser does not support it
      if (!isScreenShareSupportedByBrowser()) {
        const message = isIOS()
          ? 'iPhone browsers rarely support web screen sharing. Use a native app or a supported browser if available.'
          : 'Screen sharing is not supported by this browser. Try a different browser or device.';
        showNotification(message, 'info');
        return;
      }
      
      // Check permissions
      if (!state.isHost && !state.canPresent) {
        requestScreenShare();
        return;
      }
      
      if (state.isScreenSharing) {
        stopScreenSharing();
      } else {
        startScreenShareCountdown();
      }
    }

    function requestScreenShare() {
      if (state.screenShareRequests.some(req => req.studentId === state.currentUser?.id)) {
        showNotification('You already have a pending request', 'info');
        return;
      }
      
      const request = {
        studentId: state.currentUser?.id || 'student',
        studentName: state.currentUser?.name || 'Student',
        timestamp: Date.now()
      };
      
      state.screenShareRequests.push(request);
      
      const messagesContainer = document.getElementById('chat-messages');
      const systemDiv = document.createElement('div');
      systemDiv.className = 'message system';
      systemDiv.innerHTML = `${escapeHtml(state.currentUser?.name || 'Someone')} wants to share screen.`;
      messagesContainer.appendChild(systemDiv);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
      
      // Notify host via broadcast
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'screen-share-request',
          payload: request
        });
      }
      
      showNotification('Screen share request sent to host', 'info');
    }

    // Opens the share dialog. Sharing now starts from the "Start sharing"
    // button (a real tap), not from a timer: browsers only allow the screen
    // picker to open straight after a tap, and some (Safari, Firefox) refuse
    // it after a 3 second wait.
    function startScreenShareCountdown() {
      screenShareModal.style.display = 'flex';
      setShareMode(state.shareMode || 'motion');
    }
    function setShareMode(mode) {
      state.shareMode = mode;
      document.querySelectorAll('#screen-share-modal [data-share-mode]').forEach(b => {
        const on = b.dataset.shareMode === mode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      });
      const go = document.getElementById('share-go');
      if (go) go.textContent = mode === 'file' ? 'Choose video file' : 'Start sharing';
      document.querySelectorAll('#screen-share-modal [data-tip]').forEach(t => { t.style.display = (t.dataset.tip === (mode === 'file' ? 'file' : 'screen')) ? '' : 'none'; });
    }
    window.setShareMode = setShareMode;

    // ---- Share a video file from this computer -------------------------
    // Windows apps such as Movies & TV often are not in the browser's
    // window list, and a single window can come out black. Playing the file
    // inside the page and sending that stream always works, with its sound.
    function pickLocalVideoFile() {
      return new Promise((resolve) => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'video/*,.mkv,.mp4,.mov,.webm,.m4v,.avi';
        inp.style.display = 'none';
        document.body.appendChild(inp);
        let done = false;
        const finish = (f) => { if (done) return; done = true; inp.remove(); resolve(f || null); };
        inp.addEventListener('change', () => finish(inp.files && inp.files[0]));
        inp.addEventListener('cancel', () => finish(null));
        inp.click(); // runs inside the tap on "Choose video file"
      });
    }
    async function buildFileShareTracks() {
      const file = await pickLocalVideoFile();
      if (!file) return null;
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.className = 'fs-player';
      v.src = url; v.controls = true; v.playsInline = true; v.setAttribute('playsinline', '');
      document.body.appendChild(v);
      const cleanup = () => { try { v.pause(); } catch (_) {} v.remove(); URL.revokeObjectURL(url); state.shareVideoEl = null; };
      try {
        await new Promise((res, rej) => {
          v.addEventListener('loadedmetadata', res, { once: true });
          v.addEventListener('error', () => rej(new Error('UNSUPPORTED_VIDEO')), { once: true });
        });
        await v.play();
        const stream = v.captureStream ? v.captureStream() : (v.mozCaptureStream ? v.mozCaptureStream() : null);
        if (!stream) throw new Error('CAPTURE_UNSUPPORTED');
        await new Promise(r => setTimeout(r, 250));
        const vt = stream.getVideoTracks()[0];
        const at = stream.getAudioTracks()[0];
        if (!vt) throw new Error('NO_VIDEO_TRACK');
        const videoTrack = AgoraRTC.createCustomVideoTrack({ mediaStreamTrack: vt, optimizationMode: 'motion', encoderConfig: '720p_2' });
        const audioTrack = at ? AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: at }) : null;
        state.shareVideoEl = v;
        v.addEventListener('ended', () => { showNotification('The video finished', 'info'); stopScreenSharing(); }, { once: true });
        state.shareVideoCleanup = cleanup;
        return [videoTrack, audioTrack];
      } catch (e) {
        cleanup();
        const msg = e && e.message === 'UNSUPPORTED_VIDEO'
          ? "This browser can't play that file. Try an MP4 (H.264) or WebM, or use Chrome or Edge."
          : "Couldn't share that video. Use Chrome or Edge on a computer, or share Entire Screen instead.";
        showNotification(msg, 'end');
        return null;
      }
    }

    async function startScreenSharing() {
      screenShareModal.style.display = 'none';
      
      try {
        let screenTrack;
        // "detail" keeps text sharp but drops the frame rate to a few frames
        // per second, which makes a playing video look frozen. "motion"
        // keeps the frame rate up. "auto" also captures the shared tab's
        // sound when the person ticks "Also share tab audio".
        const wantMotion = (state.shareMode || 'motion') !== 'detail';
        if (state.shareMode === 'file') {
          screenTrack = await buildFileShareTracks();
          if (!screenTrack) return;
        } else {
        try {
          screenTrack = await AgoraRTC.createScreenVideoTrack({
            encoderConfig: wantMotion ? "720p_2" : "1080p_1",
            optimizationMode: wantMotion ? "motion" : "detail"
          }, "auto");
        } catch (screenError) {
          console.warn('Agora screen track failed, trying getDisplayMedia fallback:', screenError);
          if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
            const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
            const videoTrack = stream.getVideoTracks()[0];
            screenTrack = AgoraRTC.createCustomVideoTrack({ mediaStreamTrack: videoTrack });
          } else {
            throw screenError;
          }
        }
        }

        state.localScreenAudioTrack = null;
        if (Array.isArray(screenTrack)) {
          state.localScreenTrack = screenTrack[0];
          state.localScreenAudioTrack = screenTrack[1] || null;
        } else {
          state.localScreenTrack = screenTrack;
        }

        state.localScreenTrack.on("track-ended", () => {
          stopScreenSharing();
        });

        if (state.localVideoTrack) {
          state.localVideoTrack.stop();
          await state.client.unpublish(state.localVideoTrack);
        }

        await state.client.publish(state.localScreenAudioTrack
          ? [state.localScreenTrack, state.localScreenAudioTrack]
          : state.localScreenTrack);
        
        const uid = state.currentUser.id;
        const playerContainer = document.getElementById(`player-${uid}`);
        if (playerContainer) playerContainer.style.transform = 'none';
        
        state.localScreenTrack.play(`player-${uid}`);

        state.isScreenSharing = true;
        state.currentPresenter = state.currentUser.id;
        
        const myTile = document.getElementById(`tile-${uid}`);
        if (myTile) myTile.classList.add('screen-sharing');
        
        const shareBtn = document.querySelector('[data-action="share"]');
        if (shareBtn) {
          shareBtn.innerHTML = '<i class="fas fa-stop"></i>';
          shareBtn.setAttribute('data-tooltip', 'Stop Sharing');
        }
        
        // Broadcast screen share start
        if (state.channel) {
          state.channel.send({
            type: 'broadcast',
            event: 'screen-share-started',
            payload: {
              userId: state.currentUser.id,
              userName: state.currentUser.name
            }
          });
        }
        
        showNotification('Screen sharing started', 'share');
        if (state.shareMode === 'motion' && !state.localScreenAudioTrack) {
          setTimeout(() => showNotification('Sharing without sound. To include it, share Entire Screen or a Chrome Tab and tick the audio box.', 'info'), 1200);
        }
      } catch (error) {
        console.error("Error starting screen share:", error);
        let errorMessage = 'Failed to start screen share';
        if (error.code === 'PERMISSION_DENIED' || error.name === 'NotAllowedError' && /denied|dismiss/i.test(error.message || '')) {
          errorMessage = 'Screen share was cancelled or not allowed';
        } else if (error.name === 'NotAllowedError') {
          errorMessage = 'Screen share not allowed by browser';
        } else if (error.name === 'NotSupportedError') {
          errorMessage = 'Screen sharing not supported on this device';
        }
        showNotification(errorMessage, 'end');
      }
    }

    async function stopScreenSharing() {
      if (!state.isScreenSharing) return;

      if (state.shareVideoCleanup) { try { state.shareVideoCleanup(); } catch (_) {} state.shareVideoCleanup = null; }
      try {
        if (state.localScreenTrack) {
          state.localScreenTrack.stop();
          await state.client.unpublish(state.localScreenAudioTrack
            ? [state.localScreenTrack, state.localScreenAudioTrack]
            : state.localScreenTrack);
          state.localScreenTrack.close();
          state.localScreenTrack = null;
          if (state.localScreenAudioTrack) {
            state.localScreenAudioTrack.close();
            state.localScreenAudioTrack = null;
          }
        }

        if (state.localVideoTrack) {
          // Enable the video track before publishing (it may have been disabled)
          if (!state.localVideoTrack.enabled) {
            await state.localVideoTrack.setEnabled(true);
          }
          
          await state.client.publish(state.localVideoTrack);
          const uid = state.currentUser.id;
          const playerContainer = document.getElementById(`player-${uid}`);
          if (playerContainer) playerContainer.style.transform = 'scaleX(-1)';
          
          state.localVideoTrack.play(`player-${uid}`);
          state.isCameraOn = true;
        }

        state.isScreenSharing = false;
        state.currentPresenter = null;
        
        const uid = state.currentUser.id;
        const myTile = document.getElementById(`tile-${uid}`);
        if (myTile) myTile.classList.remove('screen-sharing');
        
        const shareBtn = document.querySelector('[data-action="share"]');
        if (shareBtn) {
          shareBtn.innerHTML = '<i class="fas fa-desktop"></i>';
          shareBtn.setAttribute('data-tooltip', 'Share Screen');
        }
        
        // Broadcast screen share stopped
        if (state.channel) {
          state.channel.send({
            type: 'broadcast',
            event: 'screen-share-stopped',
            payload: { userId: state.currentUser.id }
          });
        }
        
        showNotification('Screen sharing stopped', 'share');
      } catch (error) {
        console.error("Error stopping screen share:", error);
      }
    }

    // Host function to force-stop any screen share
    function forceStopScreenShare(userId) {
      if (!state.isHost) {
        showNotification('Only host can force-stop screen share', 'info');
        return;
      }
      
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'force-stop-screenshare',
          payload: { userId }
        });
      }
      
      if (userId === state.currentUser?.id) {
        stopScreenSharing();
      }
      
      showNotification(`Stopped screen share for user ${userId}`, 'info');
    }

    function cancelScreenShare() {
      screenShareModal.style.display = 'none';
      showNotification('Screen share cancelled', 'info');
    }

    // ============= CHAT SYSTEM REDESIGN =============
    function clearChatUnread() {
      state.chatUnreadCount = 0;
      chatUnreadBadge.textContent = '0';
      chatUnreadBadge.classList.add('hidden');
    }

    function openChatDrawer() {
      chatDrawer.classList.add('open');
      chatDrawerInput.focus();
      hideDesktopChatInput();
      clearChatUnread();
      scrollChatToBottom(true);
    }

    function closeChatDrawer() {
      chatDrawer.classList.remove('open');
      hideEmojiPicker(emojiPickerDrawer);
      if (!state.isMobile) {
        setTimeout(() => {
          showDesktopChatInput();
        }, 300);
      }
    }

    function toggleChatDrawer() {
      if (chatDrawer.classList.contains('open')) {
        closeChatDrawer();
      } else {
        openChatDrawer();
      }
    }

    document.getElementById('close-chat-drawer').addEventListener('click', closeChatDrawer);

    // Cards are built with template strings and inserted via innerHTML, so
    // their action buttons can't close over real JS values directly — this
    // keeps each card's real content keyed by a generated id, which the
    // buttons look up by id instead.
    let aiCardStore = {};
    let aiCardCounter = 0;

    function createAICard(type, title, subtitle, content, actions = []) {
      const card = document.createElement('div');
      card.className = 'ai-message-card';
      
      const icons = {
        summary: 'file-alt',
        quiz: 'question-circle',
        resources: 'lightbulb',
        attendance: 'user-check',
        general: 'robot'
      };
      
      const icon = icons[type] || 'robot';
      
      let contentHTML = '';
      if (typeof content === 'string') {
        // Escape first — this text can come from the AI response, and
        // rendering it unescaped via innerHTML would let a crafted reply
        // (or a prompt-injected one) execute arbitrary HTML/script in
        // every viewer's chat.
        contentHTML = `<p>${escapeHtml(content).replace(/\n/g, '</p><p>')}</p>`;
      } else {
        contentHTML = content;
      }

      const cardId = `aicard-${++aiCardCounter}`;
      aiCardStore[cardId] = { title, content: typeof content === 'string' ? content : '' };
      
      const actionsHTML = actions.map(action => `
        <button class="ai-card-btn ${action.primary ? 'primary' : ''}" onclick="${action.onclick ? action.onclick.replace('__CARD_ID__', cardId) : ''}">
          <i class="fas fa-${action.icon}"></i>
          ${action.text}
        </button>
      `).join('');
      
      card.innerHTML = `
        <div class="ai-card-header">
          <div class="ai-card-icon">
            <i class="fas fa-${icon}"></i>
          </div>
          <div>
            <div class="ai-card-title">${title}</div>
            <div class="ai-card-subtitle">${subtitle}</div>
          </div>
        </div>
        <div class="ai-card-content">
          ${contentHTML}
        </div>
        <div class="ai-card-actions">
          ${actionsHTML}
        </div>
      `;
      
      return card;
    }

    // ============= AI CARD ACTIONS (copy / PDF export) =============
    async function copyAICardContent(cardId) {
      const entry = aiCardStore[cardId];
      if (!entry) return;
      try {
        await navigator.clipboard.writeText(entry.content);
        showNotification('Copied to clipboard', 'info');
      } catch (err) {
        console.error('Copy failed:', err);
        showNotification('Could not copy — try selecting the text manually', 'error');
      }
    }
    window.copyAICardContent = copyAICardContent;

    let jsPDFLoadPromise = null;
    function loadJsPDF() {
      if (window.jspdf) return Promise.resolve();
      if (jsPDFLoadPromise) return jsPDFLoadPromise;
      jsPDFLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
      return jsPDFLoadPromise;
    }

    let jsPDFAutoTableLoadPromise = null;
    function loadJsPDFAutoTable() {
      if (window.jspdf && window.jspdf.jsPDF && window.jspdf.jsPDF.API && window.jspdf.jsPDF.API.autoTable) return Promise.resolve();
      if (jsPDFAutoTableLoadPromise) return jsPDFAutoTableLoadPromise;
      jsPDFAutoTableLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js';
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
      return jsPDFAutoTableLoadPromise;
    }

    async function downloadAICardAsPDF(cardId) {
      const entry = aiCardStore[cardId];
      if (!entry) return;
      try {
        await loadJsPDF();
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF();
        const pageWidth = doc.internal.pageSize.getWidth();
        const pageHeight = doc.internal.pageSize.getHeight();

        doc.setFontSize(16);
        doc.setFont(undefined, 'bold');
        doc.text(entry.title, 14, 20);
        doc.setFontSize(9);
        doc.setFont(undefined, 'normal');
        doc.setTextColor(120);
        doc.text(`${state.classTitle || 'Peerloom Board'} — ${new Date().toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}`, 14, 27);
        doc.setDrawColor(200);
        doc.line(14, 31, pageWidth - 14, 31);

        doc.setFontSize(11);
        doc.setTextColor(30);
        const lines = doc.splitTextToSize(entry.content, pageWidth - 28);
        doc.text(lines, 14, 42);

        doc.setFontSize(8);
        doc.setTextColor(150);
        doc.text('© ' + new Date().getFullYear() + ' Peerloom Technologies Limited. All rights reserved.', 14, pageHeight - 10);

        doc.save(`${entry.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`);
      } catch (err) {
        console.error('PDF export failed:', err);
        showNotification('Could not generate the PDF. Please try again.', 'error');
      }
    }
    window.downloadAICardAsPDF = downloadAICardAsPDF;

    function escapeHtml(str) {
      const div = document.createElement('div');
      div.textContent = str;
      return div.innerHTML;
    }

    function linkifyText(str) {
      const urlPattern = /(https?:\/\/[^\s<]+)/g;
      return str.replace(urlPattern, (url) => {
        // Trim trailing punctuation that isn't part of the URL itself
        const trailing = url.match(/[.,!?;:]+$/);
        const clean = trailing ? url.slice(0, -trailing[0].length) : url;
        const suffix = trailing ? trailing[0] : '';
        return `<a href="${clean}" target="_blank" rel="noopener noreferrer" class="message-link">${clean}</a>${suffix}`;
      });
    }

    // A user is treated as "at the bottom" if they're within this many
    // pixels of it — lets a message that arrives while they're basically
    // already caught up still auto-scroll, without yanking them down
    // when they've deliberately scrolled up to read history.
    const CHAT_AUTOSCROLL_THRESHOLD = 80;

    function isChatScrolledToBottom() {
      const el = document.getElementById('chat-messages');
      return el.scrollHeight - el.scrollTop - el.clientHeight < CHAT_AUTOSCROLL_THRESHOLD;
    }

    function scrollChatToBottom(force = false) {
      const el = document.getElementById('chat-messages');
      if (force || isChatScrolledToBottom()) {
        el.scrollTop = el.scrollHeight;
      }
      if (force) {
        chatJumpLatest.classList.add('hidden');
        chatJumpLatestCount.textContent = 'New messages';
      }
    }

    chatJumpLatest.addEventListener('click', () => scrollChatToBottom(true));

    document.getElementById('chat-messages').addEventListener('scroll', () => {
      if (isChatScrolledToBottom()) {
        chatJumpLatest.classList.add('hidden');
        chatJumpLatestCount.textContent = 'New messages';
      }
    });

    function updateChatEmptyState() {
      const messagesContainer = document.getElementById('chat-messages');
      const hasContent = messagesContainer.querySelector('.message, .ai-message-card');
      chatEmptyState.classList.toggle('hidden', !!hasContent);
    }

    function addMessage(text, sender, isSelf = false, fromDesktop = false, time = null, id = null) {
      // Realtime INSERT events and the initial history fetch can overlap
      // around the moment the subscription starts — without this a
      // message could be rendered twice.
      if (id != null) {
        if (state.renderedMessageIds.has(id)) return;
        state.renderedMessageIds.add(id);
      }

      const messagesContainer = document.getElementById('chat-messages');
      const wasAtBottom = isChatScrolledToBottom();
      const messageDiv = document.createElement('div');
      if (id != null) messageDiv.dataset.messageId = id;
      const timeStr = time ? new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      // Text is escaped first (so a message can never inject real HTML/
      // scripts into the page), then URLs in the now-safe text are
      // converted into real clickable links — needed for things like the
      // recording download link to actually work as a link at all.
      let safeText = linkifyText(escapeHtml(text));

      // The recording-upload message is sent as plain "🎥 Class recording
      // ready: <raw storage URL>" so every past message keeps working
      // exactly as before — but a raw Supabase storage URL is meaningless
      // to read in chat. Every client already knows the class name from
      // state.classTitle, so swap the link's visible text for that
      // instead, without touching what's actually stored in the DB.
      const recordingMatch = text.match(/^\uD83D\uDCF9 Class recording ready: (https?:\/\/\S+)$/);
      if (recordingMatch) {
        const url = recordingMatch[1];
        safeText = `\uD83D\uDCF9 Class recording ready: <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="message-link">${escapeHtml(state.classTitle || 'View recording')}</a>`;
      }

      if (sender === 'system') {
        messageDiv.className = 'message system';
        messageDiv.textContent = text;
      } else {
        messageDiv.className = isSelf ? 'message self' : 'message other';

        // Group consecutive messages from the same sender the way most
        // chat apps do, instead of repeating the name/tail on every line.
        const prev = messagesContainer.lastElementChild;
        const sameSenderAsPrev = prev
          && prev.classList.contains('message')
          && !prev.classList.contains('system')
          && prev.classList.contains(isSelf ? 'self' : 'other')
          && prev.dataset.sender === (sender || '');
        if (sameSenderAsPrev) messageDiv.classList.add('grouped');
        messageDiv.dataset.sender = sender || '';

        if (!isSelf && sender && !sameSenderAsPrev) {
          messageDiv.innerHTML = `
            <div class="message-sender">${escapeHtml(sender)}</div>
            ${safeText}
            <div class="message-time">${timeStr}</div>
          `;
        } else {
          messageDiv.innerHTML = `
            ${safeText}
            <div class="message-time">${timeStr}</div>
          `;
        }
      }
      
      messagesContainer.appendChild(messageDiv);
      updateChatEmptyState();

      const drawerOpen = chatDrawer.classList.contains('open');
      if (wasAtBottom || isSelf) {
        scrollChatToBottom(true);
      } else if (drawerOpen) {
        // Drawer is open but the user scrolled up to read history —
        // surface a "jump to latest" pill instead of yanking them down.
        chatJumpLatest.classList.remove('hidden');
      }

      // Unread badge only matters for messages that aren't ours and
      // arrived while the drawer is closed.
      if (sender !== 'system' && !isSelf && !drawerOpen) {
        state.chatUnreadCount += 1;
        chatUnreadBadge.textContent = state.chatUnreadCount > 99 ? '99+' : String(state.chatUnreadCount);
        chatUnreadBadge.classList.remove('hidden');
      }
      
      if (fromDesktop && state.desktopChatInputVisible) {
        setTimeout(() => {
          hideDesktopChatInput();
        }, 300);
      }
    }

    // ============= CHAT HISTORY =============
    // The chat previously only listened for brand-new messages, so
    // anyone joining mid-class (or reconnecting) opened to a completely
    // empty chat and lost every message sent before they arrived. This
    // backfills recent history once, before/alongside the realtime feed.
    async function loadChatHistory(gid, currentUserId) {
      try {
        const { data, error } = await supabase
          .from('live_meeting_messages')
          .select('id, sender_id, sender_name, content, created_at')
          .eq('group_id', gid)
          .order('created_at', { ascending: true })
          .limit(100);

        if (error) throw error;

        (data || []).forEach(msg => {
          addMessage(msg.content, msg.sender_name, msg.sender_id === currentUserId, false, msg.created_at, msg.id);
        });
        scrollChatToBottom(true);
      } catch (err) {
        console.error('Failed to load chat history:', err);
      }
    }

    async function sendMessage(fromDesktop = false) {
      const input = fromDesktop ? chatDesktopInput : chatDrawerInput;
      const text = input.value.trim();
      const gid = new URLSearchParams(window.location.search).get('groupId');
      
      if (text) {
        const sendBtn = fromDesktop ? desktopSendBtn : drawerSendBtn;
        sendBtn.disabled = true;
        try {
          const { error } = await supabase
            .from('live_meeting_messages')
            .insert({
              group_id: gid,
              sender_id: state.currentUser.id,
              sender_name: state.currentUser.name,
              content: text
            });

          if (error) throw error;
          
          input.value = '';
          if (fromDesktop) {
            hideDesktopChatInput();
          }
        } catch (error) {
          console.error('Error sending message:', error);
          showNotification('Failed to send message', 'info');
        } finally {
          sendBtn.disabled = false;
        }
      }
    }

    desktopSendBtn.addEventListener('click', () => sendMessage(true));
    
    drawerSendBtn.addEventListener('click', () => sendMessage(false));

    chatDesktopInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage(true);
      }
    });

    chatDrawerInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage(false);
      }
    });

    // ============= EMOJI PICKER =============
    const EMOJI_SET = ['😀','😂','😊','😍','🤔','😎','👍','👏','🙌','🎉','❤️','🔥','✅','❓','😅','😢','🙏','💡','📌','👀','🤝','😴','🎯','⭐'];

    function buildEmojiPicker(container, input) {
      container.innerHTML = EMOJI_SET.map(e => `<button type="button">${e}</button>`).join('');
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        input.value += btn.textContent;
        input.focus();
      });
    }
    buildEmojiPicker(emojiPickerDesktop, chatDesktopInput);
    buildEmojiPicker(emojiPickerDrawer, chatDrawerInput);
    updateChatEmptyState();

    function hideEmojiPicker(picker) {
      picker.classList.add('hidden');
    }

    function toggleEmojiPicker(picker) {
      const willOpen = picker.classList.contains('hidden');
      emojiPickerDesktop.classList.add('hidden');
      emojiPickerDrawer.classList.add('hidden');
      picker.classList.toggle('hidden', !willOpen);
    }

    desktopAttachBtn.addEventListener('click', () => {
      showNotification('File attachments are coming soon', 'info');
    });

    drawerAttachBtn.addEventListener('click', () => {
      showNotification('File attachments are coming soon', 'info');
    });

    desktopEmojiBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEmojiPicker(emojiPickerDesktop);
    });

    drawerEmojiBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEmojiPicker(emojiPickerDrawer);
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.emoji-picker') && !e.target.closest('#desktop-emoji-btn') && !e.target.closest('#drawer-emoji-btn')) {
        hideEmojiPicker(emojiPickerDesktop);
        hideEmojiPicker(emojiPickerDrawer);
      }
    });

    document.getElementById('modal-cancel').addEventListener('click', closeConfirmationModal);
    document.getElementById('modal-confirm').addEventListener('click', executeConfirmation);

    chatDesktopInput.addEventListener('focus', () => {
      if (!state.desktopChatInputVisible) {
        showDesktopChatInput();
      }
    });

    document.addEventListener('click', (e) => {
      const isDesktopChatInput = desktopChatInput.contains(e.target);
      const isControlBar = document.getElementById('control-bar').contains(e.target);
      const isChatButton = e.target.closest('[data-action="chat"]');
      const isChatDrawerOpen = chatDrawer.classList.contains('open');
      
      if (!isDesktopChatInput && !isControlBar && state.desktopChatInputVisible && !isChatButton && !isChatDrawerOpen) {
        hideDesktopChatInput();
      }
    });

    // ============= WHITEBOARD =============
    function toggleWhiteboard() {
      if (!state.isHost && !state.canPresent) {
        showNotification('Only host or presenters can use whiteboard', 'info');
        return;
      }
      // Only the host should become the owner when they activate the whiteboard
      const activating = !state.isWhiteboardActive;
      const previousOwnerId = state.whiteboardOwnerId;
      state.isWhiteboardActive = activating;

      if (activating) {
        // Set owner (host takes ownership)
        if (state.isHost) {
          state.whiteboardOwnerId = state.currentUser.id;
        }
        resizeCanvas();
        showNotification('Whiteboard Activated', 'whiteboard');
      } else {
        // Clearing ownership when closed
        if (state.isHost && state.whiteboardOwnerId === state.currentUser.id) {
          state.whiteboardOwnerId = null;
        }
        showNotification('Whiteboard Closed', 'whiteboard');
      }

      // Update whiteboard button active state
      const whiteboardBtn = document.querySelector('[data-action="whiteboard"]');
      if (whiteboardBtn) {
        if (activating) {
          whiteboardBtn.classList.add('active');
        } else {
          whiteboardBtn.classList.remove('active');
        }
      }

      // Update overlay and tools visibility based on ownership
      if (state.whiteboardOwnerId === state.currentUser.id) {
        whiteboardOverlay.classList.add('active');
        whiteboardTools.classList.add('active');
      } else if (state.isWhiteboardActive) {
        whiteboardOverlay.classList.add('active');
        whiteboardTools.classList.remove('active');
      } else {
        whiteboardOverlay.classList.remove('active');
        whiteboardTools.classList.remove('active');
      }

      // Update owner tile preview immediately for local owner
      const ownerIdLocal = state.whiteboardOwnerId;
      const ownerIdForCleanup = !activating ? previousOwnerId : ownerIdLocal;
      if (activating && ownerIdLocal) {
        const ownerTile = document.getElementById(`tile-${ownerIdLocal}`);
        if (ownerTile) {
          const playerContainer = document.getElementById(`player-${ownerIdLocal}`);
          if (playerContainer) playerContainer.style.display = 'none';

          let preview = document.getElementById(`wb-preview-${ownerIdLocal}`);
          if (!preview) {
            preview = document.createElement('canvas');
            preview.id = `wb-preview-${ownerIdLocal}`;
            preview.className = 'owner-whiteboard-preview';
            preview.style.position = 'absolute';
            preview.style.inset = '0';
            preview.style.width = '100%';
            preview.style.height = '100%';
            preview.style.zIndex = '1';
            ownerTile.appendChild(preview);
          }

          const pctx = preview.getContext('2d');
          preview.width = ownerTile.clientWidth || ownerTile.offsetWidth || 320;
          preview.height = ownerTile.clientHeight || ownerTile.offsetHeight || 180;
          pctx.fillStyle = '#fff';
          pctx.fillRect(0, 0, preview.width, preview.height);

          const sx = whiteboardCanvas.width ? (preview.width / whiteboardCanvas.width) : 1;
          const sy = whiteboardCanvas.height ? (preview.height / whiteboardCanvas.height) : 1;
          (state.whiteboardState || []).forEach(cmd => {
            pctx.beginPath();
            pctx.moveTo((cmd.fromX || 0) * sx, (cmd.fromY || 0) * sy);
            pctx.lineTo((cmd.toX || 0) * sx, (cmd.toY || 0) * sy);
            pctx.strokeStyle = cmd.color || '#000';
            pctx.lineWidth = Math.max(1, (cmd.lineWidth || 2) * ((sx + sy) / 2));
            pctx.lineCap = 'round';
            if (cmd.tool === 'eraser') pctx.globalCompositeOperation = 'destination-out';
            pctx.stroke();
            if (cmd.tool === 'eraser') pctx.globalCompositeOperation = 'source-over';
          });
        }
      } else if (!activating && ownerIdForCleanup) {
        const preview = document.getElementById(`wb-preview-${ownerIdForCleanup}`);
        if (preview) preview.remove();
        const playerContainer = document.getElementById(`player-${ownerIdForCleanup}`);
        if (playerContainer) playerContainer.style.display = '';
      }

      // Broadcast the toggle including owner id and sender id
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'whiteboard-toggle',
          payload: { 
            active: state.isWhiteboardActive,
            drawingCommands: state.whiteboardState,
            ownerId: state.whiteboardOwnerId,
            userId: state.currentUser.id
          }
        }).catch(err => console.log('Whiteboard toggle sync:', err));
      }
    }

    function resizeCanvas() {
      whiteboardCanvas.width = whiteboardCanvas.offsetWidth;
      whiteboardCanvas.height = whiteboardCanvas.offsetHeight;
    }

    function getCanvasCoordinates(e) {
      const rect = whiteboardCanvas.getBoundingClientRect();
      const scaleX = whiteboardCanvas.width / rect.width;
      const scaleY = whiteboardCanvas.height / rect.height;
      
      let clientX, clientY;
      if (e.type.includes('touch')) {
        clientX = e.touches[0].clientX;
        clientY = e.touches[0].clientY;
      } else {
        clientX = e.clientX;
        clientY = e.clientY;
      }
      
      return {
        x: (clientX - rect.left) * scaleX,
        y: (clientY - rect.top) * scaleY
      };
    }

    whiteboardCanvas.addEventListener('mousedown', (e) => {
      // Only the whiteboard owner may draw
      if (state.whiteboardOwnerId !== state.currentUser.id) return;
      if (!state.isWhiteboardActive) return;
      state.drawing = true;
      const { x, y } = getCanvasCoordinates(e);
      state.lastX = x;
      state.lastY = y;
    });

    whiteboardCanvas.addEventListener('touchstart', (e) => {
      // Only the whiteboard owner may draw
      if (state.whiteboardOwnerId !== state.currentUser.id) return;
      if (!state.isWhiteboardActive) return;
      e.preventDefault();
      state.drawing = true;
      const { x, y } = getCanvasCoordinates(e);
      state.lastX = x;
      state.lastY = y;
    });

    function resetCanvasContext() {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = '#0066cc';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
    }

    whiteboardCanvas.addEventListener('mousemove', (e) => {
      if (!state.drawing || state.whiteboardOwnerId !== state.currentUser.id) return;

      const { x, y } = getCanvasCoordinates(e);

      resetCanvasContext();
      ctx.beginPath();
      ctx.moveTo(state.lastX, state.lastY);
      ctx.lineTo(x, y);

      if (state.currentWhiteboardTool === 'pen') {
        ctx.stroke();
      } else if (state.currentWhiteboardTool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 20;
        ctx.stroke();
      }

      state.drawingCommands.push({
        fromX: state.lastX,
        fromY: state.lastY,
        toX: x,
        toY: y,
        tool: state.currentWhiteboardTool,
        color: state.currentWhiteboardTool === 'pen' ? '#0066cc' : 'eraser',
        lineWidth: state.currentWhiteboardTool === 'pen' ? 3 : 20
      });

      state.lastX = x;
      state.lastY = y;
    });

    whiteboardCanvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (!state.drawing || state.whiteboardOwnerId !== state.currentUser.id) return;
      
      const { x, y } = getCanvasCoordinates(e);
      
      resetCanvasContext();
      ctx.beginPath();
      ctx.moveTo(state.lastX, state.lastY);
      ctx.lineTo(x, y);
      
      if (state.currentWhiteboardTool === 'pen') {
        ctx.stroke();
      } else if (state.currentWhiteboardTool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 20;
        ctx.stroke();
      }
      
      state.drawingCommands.push({
        fromX: state.lastX,
        fromY: state.lastY,
        toX: x,
        toY: y,
        tool: state.currentWhiteboardTool,
        color: state.currentWhiteboardTool === 'pen' ? '#0066cc' : 'eraser',
        lineWidth: state.currentWhiteboardTool === 'pen' ? 3 : 20
      });
      
      state.lastX = x;
      state.lastY = y;
    });

    whiteboardCanvas.addEventListener('mouseup', () => state.drawing = false);
    whiteboardCanvas.addEventListener('mouseout', () => state.drawing = false);
    whiteboardCanvas.addEventListener('touchend', () => state.drawing = false);

    document.querySelectorAll('.whiteboard-tool[data-tool]').forEach(tool => {
      tool.addEventListener('click', () => {
        document.querySelectorAll('.whiteboard-tool').forEach(t => t.classList.remove('active'));
        tool.classList.add('active');
        state.currentWhiteboardTool = tool.dataset.tool;
        
        if (state.currentWhiteboardTool === 'clear') {
          ctx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
          resetCanvasContext();
          state.whiteboardState = [];
          // Switch back to pen after clearing
          state.currentWhiteboardTool = 'pen';
          document.querySelectorAll('.whiteboard-tool').forEach(t => t.classList.remove('active'));
          document.querySelector('.whiteboard-tool[data-tool="pen"]').classList.add('active');
          if (state.channel) {
            state.channel.send({
              type: 'broadcast',
              event: 'whiteboard-clear',
              payload: { userId: state.currentUser.id }
            });
          }
        }
      });
    });

    function closeWhiteboard() {
      // Only close if currently active
      if (!state.isWhiteboardActive) return;
      
      // Use toggleWhiteboard to properly deactivate and broadcast
      toggleWhiteboard();
    }

    function saveWhiteboard() {
      const link = document.createElement('a');
      link.download = `whiteboard-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
      link.href = whiteboardCanvas.toDataURL('image/png');
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      showNotification('Whiteboard saved to downloads', 'download');
    }

    // ============= AI FUNCTIONS REDESIGN =============
    async function generateSummary() {
      if (!state.isHost) {
        showNotification('Only the host can generate a lesson summary', 'info');
        return;
      }
      const chatHistory = Array.from(document.querySelectorAll('#chat-messages .message:not(.system):not(.ai-message-card)'))
        .map(msg => msg.textContent)
        .slice(-10)
        .join('\n');
      
      const prompt = `You are an AI teaching assistant. Summarize the following class discussion in 3-5 key points. Keep it concise and educational. Format as a clear summary with bullet points.\n\nDiscussion:\n${chatHistory}\n\nSummary:`;
      
      const summary = await callOpenAI(prompt);
      
      const messagesContainer = document.getElementById('chat-messages');
      const card = createAICard(
        'summary',
        'Lesson Summary',
        'AI-generated key points from discussion',
        summary,
        [
          { text: 'Download PDF', icon: 'file-pdf', primary: true, onclick: "downloadAICardAsPDF('__CARD_ID__')" },
          { text: 'Copy', icon: 'copy', onclick: "copyAICardContent('__CARD_ID__')" }
        ]
      );
      
      messagesContainer.appendChild(card);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }

    async function generateQuiz() {
      if (!state.isHost) {
        showNotification('Only the host can generate a pop quiz', 'info');
        return;
      }
      const chatHistory = Array.from(document.querySelectorAll('#chat-messages .message:not(.system):not(.ai-message-card)'))
        .map(msg => msg.textContent)
        .slice(-10)
        .join('\n');
      
      const prompt = `Based on the classroom discussion, generate a 3-question multiple choice quiz to test understanding. Format as clear questions with options and indicate correct answers. Make it educational and relevant.\n\nDiscussion:\n${chatHistory}`;
      
      const quiz = await callOpenAI(prompt);
      
      const messagesContainer = document.getElementById('chat-messages');
      const card = createAICard(
        'quiz',
        'Practice Quiz',
        'Test your understanding of today\'s discussion',
        quiz,
        [
          { text: 'Download PDF', icon: 'file-pdf', primary: true, onclick: "downloadAICardAsPDF('__CARD_ID__')" },
          { text: 'Copy', icon: 'copy', onclick: "copyAICardContent('__CARD_ID__')" }
        ]
      );
      
      messagesContainer.appendChild(card);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }

    async function suggestResources() {
      if (!state.isHost) {
        showNotification('Only the host can request resource suggestions', 'info');
        return;
      }
      const chatHistory = Array.from(document.querySelectorAll('#chat-messages .message:not(.system):not(.ai-message-card)'))
        .map(msg => msg.textContent)
        .slice(-10)
        .join('\n');
      
      const prompt = `Based on the classroom discussion, suggest 3-5 learning resources (books, articles, videos, websites) that would help students better understand the topics discussed. Include brief descriptions and why they're valuable.\n\nDiscussion:\n${chatHistory}\n\nSuggested Resources:`;
      
      const resources = await callOpenAI(prompt);
      
      const messagesContainer = document.getElementById('chat-messages');
      const card = createAICard(
        'resources',
        'Learning Resources',
        'AI-curated materials for deeper understanding',
        resources,
        [
          { text: 'Download PDF', icon: 'file-pdf', primary: true, onclick: "downloadAICardAsPDF('__CARD_ID__')" },
          { text: 'Copy', icon: 'copy', onclick: "copyAICardContent('__CARD_ID__')" }
        ]
      );
      
      messagesContainer.appendChild(card);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }

    function updateLockMediaButton() {
      const lockBtn = document.getElementById('lock-media-btn');
      const unlockBtn = document.getElementById('unlock-media-btn');
      
      if (state.allMuted && state.allCamerasDisabled) {
        lockBtn.style.display = 'none';
        unlockBtn.style.display = 'flex';
      } else {
        lockBtn.style.display = 'flex';
        unlockBtn.style.display = 'none';
      }
    }

    // ============= HOST TOOLS - UPDATED WITH FIXES =============
    async function muteAllParticipants() {
      if (!state.isHost) {
        showNotification('Only host can perform this action', 'info');
        return;
      }
      
      state.allMuted = true;
      state.mediaControlLocked = true;
      state.hardMuteLock = true; rosterTrack();
      
      // Update UI
      document.getElementById('mute-all-btn').style.display = 'none';
      document.getElementById('unmute-all-btn').style.display = 'flex';
      updateLockMediaButton();
      
      // Broadcast to all students
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'mute-all',
          payload: { locked: true, hardLock: true }
        });
      }
      
      // Force mute all remote users and disable their tracks
      Object.values(state.remoteUsers).forEach(user => {
        if (user.audioTrack) {
          user.audioTrack.setEnabled(false);
        }
      });
      
      // Also mute local audio for non-host users
      if (!state.isHost && state.localAudioTrack) {
        state.localAudioTrack.setEnabled(false);
        state.isMicOn = false;
        const micBtn = document.querySelector('[data-action="mic"]');
        if (micBtn) {
          micBtn.classList.remove('active');
          const micIcon = micBtn.querySelector('i');
          micIcon.classList.remove('fa-microphone');
          micIcon.classList.add('fa-microphone-slash');
          micBtn.classList.add('media-locked');
        }
      }
      
      showNotification('All participants muted and locked', 'mute');
    }

    async function unmuteAllParticipants() {
      if (!state.isHost) {
        showNotification('Only host can perform this action', 'info');
        return;
      }
      
      state.allMuted = false;
      state.mediaControlLocked = false;
      state.hardMuteLock = false; rosterTrack();
      
      // Update UI
      document.getElementById('mute-all-btn').style.display = 'flex';
      document.getElementById('unmute-all-btn').style.display = 'none';
      updateLockMediaButton();
      
      // Broadcast to all students
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'unmute-all',
          payload: { locked: false, hardLock: false }
        });
      }
      
      // Remove lock UI
      const micBtn = document.querySelector('[data-action="mic"]');
      if (micBtn) {
        micBtn.classList.remove('media-locked');
      }
      
      showNotification('Participants can now unmute', 'mic');
    }

    async function disableAllCameras() {
      if (!state.isHost) {
        showNotification('Only host can perform this action', 'info');
        return;
      }
      
      state.allCamerasDisabled = true;
      state.cameraControlLocked = true;
      state.hardCameraLock = true; rosterTrack();
      
      // Update UI
      document.getElementById('disable-cameras-btn').style.display = 'none';
      document.getElementById('enable-cameras-btn').style.display = 'flex';
      updateLockMediaButton();
      
      // Broadcast to all students
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'disable-cameras',
          payload: { locked: true, hardLock: true }
        });
      }
      
      // Force disable all remote cameras
      Object.values(state.remoteUsers).forEach(user => {
        if (user.videoTrack) {
          user.videoTrack.setEnabled(false);
        }
      });
      
      // Also disable local camera for non-host users
      if (!state.isHost && state.localVideoTrack) {
        state.localVideoTrack.setEnabled(false);
        state.isCameraOn = false;
        const camBtn = document.querySelector('[data-action="cam"]');
        if (camBtn) {
          camBtn.classList.remove('active');
          const camIcon = camBtn.querySelector('i');
          camIcon.classList.remove('fa-video');
          camIcon.classList.add('fa-video-slash');
          camBtn.classList.add('media-locked');
        }
      }
      
      showNotification('All cameras disabled and locked', 'camera');
    }

    async function enableAllCameras() {
      if (!state.isHost) {
        showNotification('Only host can perform this action', 'info');
        return;
      }
      
      state.allCamerasDisabled = false;
      state.cameraControlLocked = false;
      state.hardCameraLock = false; rosterTrack();
      
      // Update UI
      document.getElementById('disable-cameras-btn').style.display = 'flex';
      document.getElementById('enable-cameras-btn').style.display = 'none';
      updateLockMediaButton();
      
      // Broadcast to all students
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'enable-cameras',
          payload: { locked: false, hardLock: false }
        });
      }
      
      // Remove lock UI
      const camBtn = document.querySelector('[data-action="cam"]');
      if (camBtn) {
        camBtn.classList.remove('media-locked');
      }
      
      showNotification('Participants can now enable cameras', 'camera');
    }

    async function lockAllMedia() {
      if (!state.isHost) return;
      
      // Execute both actions
      await muteAllParticipants();
      await disableAllCameras();
    }

    async function unlockAllMedia() {
      if (!state.isHost) return;
      
      // Execute both actions
      await unmuteAllParticipants();
      await enableAllCameras();
    }

    async function toggleHostSpotlight() {
      if (!state.isHost) {
        showNotification('Only host can control spotlight', 'info');
        return;
      }
      
      const newState = !state.isPresentationMode;
      
      // Set spotlight to host
      state.spotlightUserId = state.currentUser.id;
      state.spotlightImmune = true;
      
      if (state.channel) {
        await state.channel.send({
          type: 'broadcast',
          event: 'spotlight',
          payload: { 
            active: newState,
            spotlightUserId: state.currentUser.id,
            immune: true
          }
        });
      }
      
      toggleSpotlightUI(newState);
    }

    function toggleSpotlightUI(active) {
      state.isPresentationMode = active;
      const container = document.getElementById('video-container');
      const spotlightBtn = document.getElementById('spotlight-btn');
      
      if (active) {
        // Move spotlighted user to first position
        const spotlightTile = document.getElementById(`tile-${state.spotlightUserId}`);
        if (spotlightTile) {
            container.prepend(spotlightTile);
        }
        container.classList.add('presentation-mode');
        if (spotlightBtn) spotlightBtn.classList.add('active');
        showNotification('Spotlight Active', 'spotlight');
      } else {
        state.spotlightUserId = null;
        state.spotlightImmune = false;
        container.classList.remove('presentation-mode');
        if (spotlightBtn) spotlightBtn.classList.remove('active');
        showNotification('Spotlight Disabled', 'spotlight');
      }
    }

    function showPendingRequests() {
      if (!state.isHost) {
        showNotification('Only host can view requests', 'info');
        return;
      }

      const requestsModal = document.getElementById('requests-modal');
      const requestsList = document.getElementById('requests-list');
      
      if (!requestsModal) {
        showNotification('Modal not found', 'end');
        return;
      }

      // Clear existing list
      requestsList.innerHTML = '';

      // Check if there are any requests
      if (state.screenShareRequests.length === 0) {
        requestsList.innerHTML = '<div style="padding:20px; text-align:center; opacity:0.7;">No pending screen share requests</div>';
        requestsModal.style.display = 'flex';
        return;
      }

      // Populate requests
      state.screenShareRequests.forEach((req, index) => {
        const div = document.createElement('div');
        div.className = 'waiting-list-item';
        
        const studentName = req.studentName || `Student ${req.studentId.slice(0, 8)}`;
        const initials = studentName.charAt(0).toUpperCase();

        div.innerHTML = `
          <div style="display:flex; align-items:center;">
            <div style="width:32px; height:32px; border-radius:50%; background:linear-gradient(135deg, var(--accent-blue), var(--accent-purple)); color:white; display:flex; align-items:center; justify-content:center; margin-right:10px; font-size:14px; font-weight:bold;">${initials}</div>
            <div style="flex:1;">
              <span style="font-weight:500;">${studentName}</span>
              <div style="font-size: 12px; opacity: 0.7; margin-top: 4px;">Requesting to share screen</div>
            </div>
          </div>
          <div class="waiting-actions">
            <button class="approve-btn" onclick="approveScreenShare(${index})" title="Approve"><i class="fas fa-check"></i></button>
            <button class="reject-btn" onclick="rejectScreenShare(${index})" title="Reject"><i class="fas fa-times"></i></button>
          </div>
        `;
        requestsList.appendChild(div);
      });

      // Show the modal
      requestsModal.style.display = 'flex';
    }

    function closeRequestsModal() {
      const requestsModal = document.getElementById('requests-modal');
      if (requestsModal) {
        requestsModal.style.display = 'none';
      }
    }

    function approveScreenShare(index) {
      if (index < 0 || index >= state.screenShareRequests.length) {
        showNotification('Invalid request', 'end');
        return;
      }

      const request = state.screenShareRequests[index];
      
      // Notify student that they can now share screen
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'screen-share-approved',
          payload: { studentId: request.studentId }
        });
      }

      // Remove from pending list
      state.screenShareRequests.splice(index, 1);
      showNotification(`Screen share approved for ${request.studentName}`, 'check');
      
      // Refresh the modal
      showPendingRequests();
    }

    function rejectScreenShare(index) {
      if (index < 0 || index >= state.screenShareRequests.length) {
        showNotification('Invalid request', 'end');
        return;
      }

      const request = state.screenShareRequests[index];
      
      // Notify student that their request was rejected
      if (state.channel) {
        state.channel.send({
          type: 'broadcast',
          event: 'screen-share-rejected',
          payload: { studentId: request.studentId }
        });
      }

      // Remove from pending list
      state.screenShareRequests.splice(index, 1);
      showNotification(`Screen share rejected for ${request.studentName}`, 'info');
      
      // Refresh the modal
      showPendingRequests();
    }

    function copyClassLink() {
      // Previously this generated a fake random URL on a domain that
      // isn't even this site (peerloom.com instead of the real deployed
      // origin), completely disconnected from the actual meeting — that's
      // why the shared link never worked. The real link needs the same
      // groupId this page itself is running on.
      const gid = new URLSearchParams(window.location.search).get('groupId');
      if (!gid) {
        showNotification('Could not determine this class\'s link — try reloading the page.', 'error');
        return;
      }
      const link = `${window.location.origin}${window.location.pathname}?groupId=${encodeURIComponent(gid)}`;
      navigator.clipboard.writeText(link);
      showNotification('Class link copied to clipboard', 'link');
    }

    // ============= HAND RAISE SYSTEM WITH FIXES =============
    function toggleHandRaise(btn) {
      if (!state.currentUser) return;
      
      // HAND RAISE LOCK: Check if hand is already raised
      if (state.raisedHands.has(state.currentUser.id)) {
        showNotification('You have already raised your hand', 'info');
        return;
      }
      
      state.isHandRaised = !state.isHandRaised;
      if (state.isHandRaised) {
        btn.classList.add('active');
        
        // Add hand icon to video tile
        const userTile = document.getElementById(`tile-${state.currentUser.id}`);
        if (userTile) {
          const existingIcon = userTile.querySelector('.hand-icon');
          if (!existingIcon) {
            const handIcon = document.createElement('div');
            handIcon.className = 'hand-icon';
            handIcon.innerHTML = '✋';
            userTile.appendChild(handIcon);
            userTile.classList.add('hand-raised');
          }
        }
        
        // Add to raised hands map with timestamp
        state.raisedHands.set(state.currentUser.id, {
          name: state.currentUser.name,
          timestamp: Date.now(),
          userId: state.currentUser.id
        });
        
        // Broadcast hand raise
        if (state.channel) {
          state.channel.send({
            type: 'broadcast',
            event: 'hand-raise',
            payload: {
              userId: state.currentUser.id,
              userName: state.currentUser.name,
              action: 'raise'
            }
          });
        }
        
        // Add message to chat for host
        if (state.isHost) {
          addMessage(`${state.currentUser.name} raised hand ✋`, 'system');
        }
        
        showNotification('Hand Raised', 'hand');
      } else {
        lowerHand(state.currentUser.id);
      }
    }

    function lowerHand(userId) {
      const handInfo = state.raisedHands.get(userId);
      if (!handInfo) return;
      
      // Remove hand icon from correct tile
      const userTile = document.getElementById(`tile-${userId}`);
      if (userTile) {
        const handIcon = userTile.querySelector('.hand-icon');
        if (handIcon) handIcon.remove();
        userTile.classList.remove('hand-raised');
      }
      
      // Remove from map
      state.raisedHands.delete(userId);
      
      // If it's the current user, update button
      if (userId === state.currentUser?.id) {
        state.isHandRaised = false;
        const handBtn = document.querySelector('[data-action="hand"]');
        if (handBtn) handBtn.classList.remove('active');
      }
      
      // Broadcast hand lower
      if (state.channel && state.isHost) {
        state.channel.send({
          type: 'broadcast',
          event: 'hand-lower',
          payload: { userId }
        });
      }
    }

    function clearAllHands() {
      if (!state.isHost) {
        showNotification('Only host can clear all hands', 'info');
        return;
      }
      
      // Lower all raised hands
      state.raisedHands.forEach((handInfo, userId) => {
        lowerHand(userId);
      });
      
      showNotification('All hands cleared', 'hand');
    }

    // ============= HELPER FUNCTIONS =============
    async function toggleRecording(btn) {
      if (!state.isHost) {
        showNotification('Only host can record', 'info');
        return;
      }

      if (!state.isRecording) {
        // START RECORDING
        // There's no Agora Cloud Recording server wired up here (that's a
        // separate backend service requiring its own API credentials), so
        // this captures via the browser's own screen-capture + MediaRecorder
        // APIs. Browsers use the exact same permission dialog for "share
        // your screen" and "record your screen" — there's no way to make
        // that native dialog itself look different — so a confirmation
        // modal (not just a toast, which can be missed right before the
        // native dialog pops up) explains this up front and tells the
        // host exactly what to pick.
        showConfirmationModal(
          'Start Recording?',
          'Recording uses your browser\u2019s own screen-capture permission — the same dialog used for screen sharing, since there\u2019s no separate "recording" permission in browsers. In the dialog that opens next, choose "This Tab" and make sure "Share tab audio" is checked so sound is captured too.',
          () => startRecordingCapture(btn)
        );
      } else {
        // STOP RECORDING — actual upload/posting happens in the
        // MediaRecorder's onstop handler once the final chunk is flushed.
        state.isRecording = false;
        btn.classList.remove('recording');
        const recBadge = document.getElementById('rec-indicator');
        if (recBadge) recBadge.classList.add('hidden');
        showNotification('Finishing recording\u2026', 'recording');
        if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
          state.mediaRecorder.stop();
        }
        if (state.recordingStream) {
          state.recordingStream.getTracks().forEach(t => t.stop());
        }
      }
    }

    async function startRecordingCapture(btn) {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { displaySurface: 'browser' },
          audio: true
        });

        state.recordedChunks = [];
        const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
          ? 'video/webm;codecs=vp9,opus'
          : 'video/webm';
        state.mediaRecorder = new MediaRecorder(stream, { mimeType });
        state.recordingStream = stream;

        state.mediaRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) state.recordedChunks.push(e.data);
        };

        state.mediaRecorder.onstop = () => finishRecordingAndUpload();

        // If the host stops sharing from the browser's own "Stop sharing"
        // control (not our button), treat that the same as pressing stop.
        stream.getVideoTracks()[0].addEventListener('ended', () => {
          if (state.isRecording) toggleRecording(btn);
        });

        state.mediaRecorder.start(1000); // collect data in 1s chunks
        state.isRecording = true;
        btn.classList.add('recording');
        const recBadge = document.getElementById('rec-indicator');
        if (recBadge) recBadge.classList.remove('hidden');
        showNotification('Recording started', 'recording');
      } catch (err) {
        console.error('Could not start recording:', err);
        if (err.name === 'NotAllowedError') {
          showNotification('Recording needs screen-capture permission — try again and allow it in the dialog', 'error');
        } else {
          showNotification('Could not start recording. Please try again.', 'error');
        }
      }
    }

    async function finishRecordingAndUpload() {
      try {
        if (!state.recordedChunks.length) {
          showNotification('Recording was empty — nothing to upload.', 'error');
          return;
        }
        const blob = new Blob(state.recordedChunks, { type: 'video/webm' });
        const gid = new URLSearchParams(window.location.search).get('groupId');
        const fileName = `${gid}/${Date.now()}-${(state.classTitle || 'class').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.webm`;

        showNotification('Uploading recording\u2026', 'recording');
        const { error: uploadError } = await supabase.storage
          .from('class_recordings')
          .upload(fileName, blob, { contentType: 'video/webm', upsert: false });

        if (uploadError) throw uploadError;

        const { data: publicUrlData } = supabase.storage.from('class_recordings').getPublicUrl(fileName);
        const downloadUrl = publicUrlData?.publicUrl;

        // Posted to live_meeting_messages (the isolated class-chat table),
        // not group_messages — a class recording shouldn't leak into the
        // group's regular chatroom any more than any other in-class chat
        // message should.
        await supabase.from('live_meeting_messages').insert({
          group_id: gid,
          sender_id: state.currentUser.id,
          sender_name: state.currentUser.name,
          content: `\uD83D\uDCF9 Class recording ready: ${downloadUrl}`
        });

        showNotification('Recording uploaded — available in class chat', 'download');
      } catch (err) {
        console.error('Recording upload failed:', err);
        showNotification('Could not upload the recording. Please try again.', 'error');
      } finally {
        state.recordedChunks = [];
        state.mediaRecorder = null;
        state.recordingStream = null;
      }
    }

    // ============= LIVE CAPTIONS =============
    // No server-side transcription service is wired up here, so this uses
    // the browser's own Web Speech API (Chrome/Edge; not reliably
    // supported in Firefox/Safari). Whoever is currently unmuted has
    // their own device transcribe their own mic locally, and the
    // resulting text is broadcast to everyone else over the existing
    // realtime channel — each viewer then decides independently whether
    // to actually display incoming captions, via their own toggle.
    function toggleCaptions(btn) {
      state.captionsEnabled = !state.captionsEnabled;
      btn.classList.toggle('active', state.captionsEnabled);
      const overlay = document.getElementById('captions-overlay');

      if (state.captionsEnabled) {
        showNotification('Live captions on', 'info');
        if (state.isMicOn) startSpeechRecognition();
      } else {
        showNotification('Live captions off', 'info');
        overlay.classList.add('hidden');
        overlay.textContent = '';
      }
    }

    function startSpeechRecognition() {
      if (state.speechRecognition) return; // already running
      const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRecognitionAPI) {
        if (state.captionsEnabled) {
          showNotification('Live captions aren\u2019t supported in this browser \u2014 try Chrome or Edge', 'error');
        }
        return;
      }

      try {
        const recognition = new SpeechRecognitionAPI();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = 'en-US';

        recognition.onresult = (event) => {
          let finalText = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
          }
          if (finalText.trim() && state.channel) {
            state.channel.send({
              type: 'broadcast',
              event: 'caption',
              payload: { userId: state.currentUser.id, name: state.currentUser.name, text: finalText.trim() }
            });
          }
        };

        recognition.onerror = (event) => {
          // "no-speech" fires constantly during normal silence between
          // sentences — not a real error, just restart quietly.
          if (event.error !== 'no-speech') {
            console.warn('Speech recognition error:', event.error);
          }
        };

        recognition.onend = () => {
          // Auto-restart while the mic is still on — the API stops itself
          // periodically even during continuous use.
          if (state.isMicOn && state.speechRecognition) {
            try { recognition.start(); } catch (e) { /* already starting */ }
          }
        };

        recognition.start();
        state.speechRecognition = recognition;
      } catch (err) {
        console.error('Could not start speech recognition:', err);
      }
    }

    function stopSpeechRecognition() {
      if (state.speechRecognition) {
        const rec = state.speechRecognition;
        state.speechRecognition = null; // clear first so onend doesn't auto-restart
        try { rec.stop(); } catch (e) { /* already stopped */ }
      }
    }

    let captionHideTimeout = null;
    function showCaption(name, text) {
      const overlay = document.getElementById('captions-overlay');
      overlay.innerHTML = `<span class="caption-speaker">${escapeHtml(name)}:</span> ${escapeHtml(text)}`;
      overlay.classList.remove('hidden');
      clearTimeout(captionHideTimeout);
      captionHideTimeout = setTimeout(() => {
        overlay.classList.add('hidden');
      }, 5000);
    }

    function endCall() {
      if (state.waitingRoomInterval) clearInterval(state.waitingRoomInterval);
      const title = state.isHost ? 'End Class for All?' : 'Leave Class?';
      const message = state.isHost 
        ? 'Are you sure you want to end this class for all participants?' 
        : 'Are you sure you want to leave the class?';

      showConfirmationModal(
        title,
        message,
        async () => {
          state.isIntentionalLeave = true;
          if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
          showNotification(state.isHost ? 'Ending class...' : 'Leaving class...', 'end');
          
          // If host, clear the waiting room/meeting requests for this session
          if (state.isHost) {
            const gid = new URLSearchParams(window.location.search).get('groupId');
            if (gid) {
              await supabase.from('meeting_requests').delete().eq('group_id', gid);
            }
            
            // Broadcast end meeting to all participants
            if (state.channel) {
              await state.channel.send({
                type: 'broadcast',
                event: 'end-meeting-for-all',
                payload: {}
              });
            }
          }
          
          // Leave Agora Channel
          if (state.client) {
            state.client.leave();
            if (state.localAudioTrack) state.localAudioTrack.close();
            if (state.localVideoTrack) state.localVideoTrack.close();
          }

          setTimeout(() => {
            const gid = new URLSearchParams(window.location.search).get('groupId');
            const fromLecturer = new URLSearchParams(window.location.search).get('from') === 'lecturer';
            if (gid) {
              window.location.href = `chatroom.html?groupId=${gid}${fromLecturer ? '&from=lecturer' : ''}`;
            } else {
              window.location.href = exitDestination(false);
            }
          }, 500);
        }
      );
    }

    // ---- Connection handling -------------------------------------------
    // The SDK already retries by itself (RECONNECTING). It only reports
    // DISCONNECTED once it has given up. We then rejoin automatically,
    // quietly, with backoff, and only ask the person for help if several
    // attempts in a row fail.
    function setConnUI(mode, text) {
      let pill = document.getElementById('conn-pill');
      if (!pill) {
        pill = document.createElement('div');
        pill.id = 'conn-pill';
        pill.setAttribute('role', 'status');
        pill.setAttribute('aria-live', 'polite');
        pill.innerHTML = '<span class="conn-dot"></span><span class="conn-text"></span>';
        document.body.appendChild(pill);
      }
      document.body.classList.toggle('is-reconnecting', mode === 'reconnecting');
      if (mode === 'ok') { pill.classList.remove('show', 'reconnecting', 'offline'); return; }
      pill.querySelector('.conn-text').textContent = text || '';
      pill.classList.toggle('reconnecting', mode === 'reconnecting');
      pill.classList.toggle('offline', mode === 'offline');
      pill.classList.add('show');
    }

    function handleConnectionState(cur, prev) {
      if (state.isIntentionalLeave) return;
      if (cur === 'RECONNECTING') {
        setConnUI('reconnecting', 'Connection lost. Reconnecting\u2026');
      } else if (cur === 'CONNECTED') {
        if (prev === 'RECONNECTING') {
          setConnUI('ok');
          showNotification('Back online', 'check');
          pruneStaleTiles();
        } else {
          setConnUI('ok');
        }
        document.getElementById('error-modal').style.display = 'none';
      } else if (cur === 'DISCONNECTED') {
        scheduleAutoRejoin('disconnected');
      }
    }

    function scheduleAutoRejoin(why) {
      if (state.isIntentionalLeave || state.isRejoining || state.reconnectTimer) return;
      if (!state.currentUser || !state.joinedOnce) return;
      const n = state.reconnectAttempts;
      if (n >= 6) {
        setConnUI('ok');
        showCriticalError("We couldn't get you back into the class automatically. Check your internet connection, then tap Rejoin.");
        return;
      }
      if (!navigator.onLine) {
        setConnUI('offline', "You're offline. We'll reconnect when you're back.");
        return; // the 'online' listener calls this again
      }
      setConnUI('reconnecting', n === 0 ? 'Reconnecting\u2026' : `Reconnecting\u2026 (attempt ${n + 1})`);
      const delay = Math.min(800 * Math.pow(2, n), 8000);
      state.reconnectTimer = setTimeout(async () => {
        state.reconnectTimer = null;
        await performRejoin({ silent: true });
      }, delay);
    }

    async function performRejoin(o = {}) {
      if (state.isRejoining) return false;
      const gid = new URLSearchParams(window.location.search).get('groupId');
      if (!gid || !state.currentUser) { window.location.reload(); return false; }
      state.isRejoining = true;
      state.isIntentionalLeave = false;
      if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
      const silent = !!o.silent;
      document.getElementById('error-modal').style.display = 'none';
      if (!silent) {
        setConnUI('reconnecting', 'Rejoining\u2026');
      }
      let ok = false;
      try {
        ok = await initAgora(gid, state.currentUser.id, state.currentUser.name, { silent: true });
        if (ok) {
          // A student who was speaking before the drop goes back on stage.
          rosterTrack();
          setConnUI('ok');
          showNotification('Back in the class', 'check');
          setTimeout(pruneStaleTiles, 4000);
        } else {
          state.reconnectAttempts += 1;
        }
      } catch (e) {
        console.error('Rejoin failed', e);
        state.reconnectAttempts += 1;
      } finally {
        state.isRejoining = false;
      }
      if (!ok) {
        if (silent) scheduleAutoRejoin('retry');
        else showCriticalError("Still can't connect. Check your internet connection and try again.");
      }
      return ok;
    }

    // Manual button in the error dialog.
    async function rejoinSession() {
      state.reconnectAttempts = 0;
      await performRejoin({ silent: false });
    }

    window.addEventListener('online', () => {
      if (state.isIntentionalLeave || !state.joinedOnce) return;
      const s = state.client?.connectionState;
      if (s === 'DISCONNECTED' || s === 'DISCONNECTING' || !state.client) {
        state.reconnectAttempts = 0;
        scheduleAutoRejoin('online');
      } else {
        setConnUI('ok');
      }
    });
    window.addEventListener('offline', () => {
      if (state.isIntentionalLeave || !state.joinedOnce) return;
      setConnUI('offline', "You're offline. We'll reconnect when you're back.");
    });
    // Coming back to the tab (phone unlocked, app switched back): if the
    // connection died while hidden, start recovering straight away.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || state.isIntentionalLeave || !state.joinedOnce) return;
      const s = state.client?.connectionState;
      if (s === 'DISCONNECTED') { state.reconnectAttempts = 0; scheduleAutoRejoin('visible'); }
    });

    // ---- Roster toasts, merged so a busy class doesn't spam --------------
    const rosterBuf = { joined: [], left: [], dropped: [], timer: null };
    function queueRosterToast(kind, name) {
      rosterBuf[kind].push(name);
      if (rosterBuf.timer) return;
      rosterBuf.timer = setTimeout(() => {
        rosterBuf.timer = null;
        const fmt = (arr, verb) => {
          if (!arr.length) return;
          const first = arr[0];
          const msg = arr.length === 1 ? `${first} ${verb}` : `${first} and ${arr.length - 1} other${arr.length > 2 ? 's' : ''} ${verb}`;
          showNotification(msg, verb === 'joined' ? 'user' : 'info');
          arr.length = 0;
        };
        fmt(rosterBuf.joined, 'joined');
        fmt(rosterBuf.left, 'left');
        fmt(rosterBuf.dropped, 'lost connection');
      }, 1800);
    }

    function showConfirmationModal(title, message, callback) {
      state.confirmationCallback = callback;
      document.getElementById('modal-title').textContent = title;
      document.getElementById('modal-message').textContent = message;
      document.getElementById('confirmation-modal').style.display = 'flex';
    }

    function closeConfirmationModal() {
      document.getElementById('confirmation-modal').style.display = 'none';
      state.confirmationCallback = null;
    }

    function executeConfirmation() {
      if (state.confirmationCallback) {
        state.confirmationCallback();
      }
      closeConfirmationModal();
    }

    // ============= NOTIFICATION PERMISSIONS & SOUNDS =============
    async function requestNotificationPermissions() {
      if ('Notification' in window && Notification.permission === 'default') {
        try {
          const permission = await Notification.requestPermission();
          if (permission === 'granted') {
            console.log('Notification permission granted');
          }
        } catch (error) {
          console.log('Notification permission request failed:', error);
        }
      }
    }

    function playNotificationSound() {
      try {
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        
        oscillator.frequency.value = 800;
        oscillator.type = 'sine';
        
        gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.5);
        
        oscillator.start(audioContext.currentTime);
        oscillator.stop(audioContext.currentTime + 0.5);
      } catch (error) {
        console.log('Notification sound error:', error);
      }
    }

    const TOAST_ICONS = {
      recording: ['circle-dot', 'var(--red)'], hand: ['hand', 'var(--accent-yellow)'], mic: ['microphone', 'var(--accent-green)'],
      camera: ['video', 'var(--accent-green)'], ai: ['robot', 'var(--accent-purple)'], theme: ['palette', 'var(--accent-purple)'],
      user: ['user', 'var(--accent-blue)'], share: ['desktop', 'var(--accent-blue)'], end: ['phone-slash', 'var(--red)'],
      download: ['download', 'var(--accent-green)'], link: ['link', 'var(--accent-blue)'], check: ['circle-check', 'var(--accent-green)'],
      spotlight: ['star', 'var(--accent-yellow)'], error: ['triangle-exclamation', 'var(--red)'], info: ['circle-info', 'var(--accent-blue)']
    };
    let lastToast = { msg: '', at: 0 };
    function showNotification(message, type = 'info') {
      const now = Date.now();
      if (message === lastToast.msg && now - lastToast.at < 2500) return; // identical repeat
      lastToast = { msg: message, at: now };

      // Only use the system notification when the tab isn't in front.
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('PeerLoom', { body: message, icon: '/favicon.ico', tag: 'peerloom-notification' });
          playNotificationSound();
        } catch (error) { console.log('Notification error:', error); }
      }

      let stack = document.getElementById('toast-stack');
      if (!stack) {
        stack = document.createElement('div');
        stack.id = 'toast-stack';
        stack.setAttribute('role', 'status');
        stack.setAttribute('aria-live', 'polite');
        document.body.appendChild(stack);
      }
      while (stack.children.length >= 3) stack.firstElementChild.remove();

      const [icon, color] = TOAST_ICONS[type] || TOAST_ICONS.info;
      const t = document.createElement('div');
      t.className = 'lg-toast';
      // messages can embed another participant's display name, which that
      // person controls, so it is always escaped
      t.innerHTML = `<i class="fas fa-${icon}" style="color:${color}"></i><span>${escapeHtml(message)}</span>`;
      stack.appendChild(t);
      setTimeout(() => {
        t.classList.add('out');
        setTimeout(() => t.remove(), 280);
      }, 3200);
    }

    // ============= HOME BUTTON =============
    // Deliberately separate from "Leave"/"End Call": Home always goes to
    // the dashboard, without ending the class or leaving the call for
    // anyone else — it's a quick escape hatch to the rest of the app, not
    // an exit action, so it skips the leave-confirmation flow entirely.
    document.getElementById('home-btn')?.addEventListener('click', () => {
      window.location.href = homeDestination();
    });

    // ============= THEME TOGGLE =============
    document.getElementById('dark-mode-toggle').addEventListener('click', () => {
      document.body.classList.toggle('light-mode');
      document.body.classList.toggle('dark-mode');
      const icon = document.querySelector('#dark-mode-toggle i');
      if (icon) {
        icon.classList.toggle('fa-moon');
        icon.classList.toggle('fa-sun');
      }
      showNotification(document.body.classList.contains('light-mode') ? 'Light Mode' : 'Dark Mode', 'theme');
    });

    // ============= AI PANEL =============
    document.getElementById('ai-toggle').addEventListener('click', () => {
      aiPanel.classList.toggle('open');
    });

    // ============= AGORA VIDEO LOGIC WITH 10,000 USER FIXES =============
    async function initAgora(channelName, uid, userName, opts = {}) {
      updateLoadingStatus("Checking system requirements...");
      
      if (!state.agoraAppId) {
        showCriticalError("Configuration Error: Agora App ID is missing.");
        return false;
      }

      if (!AgoraRTC.checkSystemRequirements()) {
        showNotification("Your browser does not support video calling.", "end");
        return false;
      }

      // "rtc" mode treats every participant as an equal peer — it's built
      // for small interactive calls and doesn't meaningfully scale past a
      // few dozen people all publishing at once. "live" mode (Agora's
      // broadcast profile) is what actually supports thousands of
      // concurrent viewers: the lecturer publishes as "host", and students
      // join as "audience" (receive-only by default, at a fraction of the
      // resource cost), with Agora's network fanning the stream out to
      // everyone instead of each viewer connecting to each other.
      // Never leave a previous client (and its listeners) alive: two live
      // clients with the same uid is what made one person show up twice
      // after a network drop.
      if (state.client) {
        const old = state.client;
        state.client = null;
        try { old.removeAllListeners(); } catch (_) {}
        try { await old.leave(); } catch (_) {}
      }
      state.client = AgoraRTC.createClient({ mode: "live", codec: "vp8" });
      const thisClient = state.client;
      await state.client.setClientRole(state.isHost ? "host" : "audience");

      state.client.on("user-published", handleUserPublished);
      state.client.on("user-unpublished", handleUserUnpublished);
      
      state.client.on("user-joined", (user) => {
        // They are (back) in the channel: cancel any pending removal of
        // their tile so a quick network blip never flickers or duplicates.
        cancelTileRemoval(user.uid);
        if (!state.isHost) return; // students don't need a toast for every join
        const student = state.students.find(s => s.id === user.uid);
        queueRosterToast('joined', student?.name || 'A student');
      });

      state.client.on("user-left", (user, reason) => {
        const uid = user.uid;
        // Don't remove right away. When someone's network drops and they
        // come straight back with the same id, the old session's "left"
        // event can arrive AFTER the new session's "joined" event; removing
        // immediately would delete the fresh tile (or leave two behind).
        // A short grace period, cancelled by a re-join, fixes both.
        scheduleTileRemoval(uid, reason === 'Quit' ? 1200 : 7000);

        if (state.raisedHands.has(uid)) state.raisedHands.delete(uid);
        state.promotedSpeakers.delete(uid);

        if (state.isHost) {
          const student = state.students.find(s => s.id === uid);
          queueRosterToast(reason === 'ServerTimeOut' ? 'dropped' : 'left', student?.name || 'A student');
        }
      });

      state.client.on("connection-state-change", (curState, prevState) => {
        if (state.client !== thisClient) return; // stale client
        handleConnectionState(curState, prevState);
      });

      state.client.on("network-quality", (stats) => {
        const uid = state.currentUser.id;
        const quality = Math.max(stats.downlinkNetworkQuality, stats.uplinkNetworkQuality);
        updateNetworkUI(quality);
      });
      
      state.client.on("exception", (event) => {
        if (event.code === 1003) {
           showNotification("Microphone/Camera error. Check devices.", "end");
        }
      });
      
      state.client.on("token-privilege-will-expire", async () => {
        console.log("Token expiring soon, renewing...");
        await renewToken(channelName, uid);
      });

      try {
        updateLoadingStatus("Authenticating...");
        let token = null;
        
        console.log("Agora App ID:", state.agoraAppId)

        try {
          const { data, error } = await supabase.functions.invoke('generate-agora-token', {
            body: { channelName, uid }
          });
          if (error) throw error;
          if (data?.token) token = data.token;
        } catch (error) {
          console.error("Token fetch failed:", error);
          if (error) {
             showNotification("Warning: Token server unreachable. Video may fail.", "end");
          }
        }

        updateLoadingStatus("Connecting to media server...");
        // Agora's SDK can end up in a state where it silently retries a
        // failed "choose server" step forever (e.g. when its domains are
        // DNS-blocked by a network/firewall) without ever resolving or
        // rejecting join() — the caller just hangs indefinitely with no
        // error and no way out except a manual refresh. Race it against a
        // timeout so a blocked network produces a real, actionable error
        // instead of a silently stuck loading screen.
        await Promise.race([
          state.client.join(state.agoraAppId, channelName, token, uid),
          new Promise((_, reject) => setTimeout(() => {
            reject(new Error("JOIN_TIMEOUT"));
          }, 20000))
        ]);

        // AUDIENCE-FIRST JOIN: a student joins as a pure viewer with no
        // local tracks and nothing published — this is what actually makes
        // large classes cheap to run on Agora's side. Publishing muted
        // tracks for every single student (the previous behavior) meant
        // every viewer still counted as a full publisher, which defeats
        // the entire point of "live" broadcast mode and is exactly what
        // caps how many people a channel can realistically hold. Tracks
        // are only created, and the student only promoted to the "host"
        // role, the moment they actually try to unmute — see toggleMic /
        // toggleCam via ensureCanPublish() below.
        if (!state.isHost) {
          state.forceListenOnly = false;
          // The join screen (or the state before a network drop) says what
          // this student had on. Publish exactly that; with nothing chosen
          // they join as a pure viewer, which is the cheap path.
          const wantsMedia = !!(state.isMicOn || state.isCameraOn);
          const locked = {
            mic: !!(state.mediaControlLocked || state.hardMuteLock),
            cam: !!(state.cameraControlLocked || state.hardCameraLock)
          };
          if (locked.mic) state.isMicOn = false;
          if (locked.cam) state.isCameraOn = false;
          if ((state.isMicOn || state.isCameraOn) && wantsMedia) {
            const ok = await ensureCanPublish();
            if (!ok) { state.isMicOn = false; state.isCameraOn = false; }
          } else {
            state.isMicOn = false; state.isCameraOn = false;
          }
        } else {
          // Host always has tracks and publishes immediately.
          try {
            if (state.localAudioTrack || state.localVideoTrack) {
              // Devices already open (chosen on the join screen, or kept across
              // a network drop): keep them, with mic/camera on or off as chosen.
              if (state.localAudioTrack) await state.localAudioTrack.setEnabled(!!state.isMicOn);
              if (state.localVideoTrack) await state.localVideoTrack.setEnabled(!!state.isCameraOn);
            } else {
              updateLoadingStatus("Accessing camera and microphone...");
              [state.localAudioTrack, state.localVideoTrack] = await requestMediaWithRetry(2, 500);
              state.localAudioTrack.setEnabled(true);
              state.localVideoTrack.setEnabled(true);
              state.isMicOn = true;
              state.isCameraOn = true;
            }
            await state.client.publish([state.localAudioTrack, state.localVideoTrack].filter(Boolean));
          } catch (permError) {
            if (permError.name === 'NotAllowedError') {
              showNotification("Microphone/Camera access denied. Please check browser settings.", "end");
              return false;
            }
            throw permError;
          }
        }
        
        const container = document.getElementById('video-container');
        const hostTile = document.getElementById('host-tile') || (state.isHost ? document.getElementById(`tile-${uid}`) : null);
        
        if (state.isHost && hostTile) {
          hostTile.id = `tile-${uid}`;
          hostTile.innerHTML = '';
          
          const ph = document.createElement('div');
          ph.className = 'video-placeholder';
          
          if (state.currentUser.photo) {
             ph.innerHTML = `
              <img src="${state.currentUser.photo}" style="width: 100%; height: 100%; object-fit: cover; position: absolute; inset: 0; filter: blur(20px); opacity: 0.3;">
              <div style="position: relative; z-index: 1;">
                <img src="${state.currentUser.photo}" style="width: 80px; height: 80px; border-radius: 50%; object-fit: cover; border: 2px solid rgba(255,255,255,0.2); box-shadow: 0 4px 12px rgba(0,0,0,0.3); display: block; margin: 0 auto;">
                <i class="fas fa-crown" style="font-size: 24px; color: var(--accent-yellow); position: absolute; top: -10px; right: -10px; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.5));"></i>
              </div>
             `;
          } else {
             ph.innerHTML = '<i class="fas fa-crown" style="font-size: 36px; color: white;"></i>';
          }
          hostTile.appendChild(ph);

          const playerContainer = document.createElement('div');
          playerContainer.id = `player-${uid}`;
          playerContainer.style.width = '100%';
          playerContainer.style.height = '100%';
          playerContainer.style.position = 'absolute';
          playerContainer.style.top = '0';
          playerContainer.style.left = '0';
          playerContainer.style.zIndex = '1';
          playerContainer.style.transform = 'scaleX(-1)';
          hostTile.appendChild(playerContainer);
          
          const nameTag = document.createElement('div');
          nameTag.className = 'name-tag';
          nameTag.style.zIndex = '2';
          nameTag.innerHTML = `<span>${escapeHtml(userName)} (You)</span><span class="host-badge">HOST</span>`;
          hostTile.appendChild(nameTag);
          
          if (state.localVideoTrack) {
            state.localVideoTrack.play(`player-${uid}`);
          }
          const player = hostTile.querySelector(`#player-${uid}`);
          if (player) player.style.opacity = state.isCameraOn ? '1' : '0';
        } else {
          // Create video tile for self (student view). Remove any earlier
          // copy first so a rejoin can never leave two of "you".
          document.querySelectorAll(`[id="tile-${uid}"]`).forEach(el => el.remove());
          const localPlayerDiv = createVideoTile(uid, userName + " (You)", true, state.currentUser.photo);
          if (localPlayerDiv) {
            container.appendChild(localPlayerDiv);
            if (state.localVideoTrack) {
              state.localVideoTrack.play(`player-${uid}`);
            }
            const player = localPlayerDiv.querySelector(`#player-${uid}`);
            if (player) player.style.opacity = state.isCameraOn ? '1' : '0';
          }
        }

        // Update control bar UI to match actual state
        const micBtn = document.querySelector('[data-action="mic"]');
        const camBtn = document.querySelector('[data-action="cam"]');
        
        if (micBtn) {
          const micIcon = micBtn.querySelector('i');
          if (micIcon) {
            if (state.isMicOn) {
              micIcon.classList.remove('fa-microphone-slash');
              micIcon.classList.add('fa-microphone');
              micBtn.classList.add('active');
            } else {
              micIcon.classList.remove('fa-microphone');
              micIcon.classList.add('fa-microphone-slash');
              micBtn.classList.remove('active');
            }
          }
        }
        
        if (camBtn) {
          const camIcon = camBtn.querySelector('i');
          if (camIcon) {
            if (state.isCameraOn) {
              camIcon.classList.remove('fa-video-slash');
              camIcon.classList.add('fa-video');
              camBtn.classList.add('active');
            } else {
              camIcon.classList.remove('fa-video');
              camIcon.classList.add('fa-video-slash');
              camBtn.classList.remove('active');
            }
          }
        }
        
        if (!opts.silent) showNotification("Connected to video stream", "camera");
        
        if (loadingOverlay) loadingOverlay.classList.add('hidden');

        // Start detecting who is speaking
        startSpeakingDetection();

        // Host Welcome Message
        if (state.isHost && !opts.silent) {
          const overlay = document.getElementById('waiting-room-overlay');
          if (overlay) {
            const content = overlay.querySelector('.waiting-content');
            if (content) {
              const avatarHtml = state.currentUser.photo 
                ? `<img src="${state.currentUser.photo}" style="width: 80px; height: 80px; border-radius: 50%; object-fit: cover; margin-bottom: 20px; border: 3px solid var(--accent-green); box-shadow: 0 0 20px rgba(0,255,148,0.3);">`
                : `<i class="fas fa-check-circle" style="font-size: 64px; color: var(--accent-green); margin-bottom: 20px;"></i>`;
              
              content.innerHTML = `
              ${avatarHtml}
              <h2 style="margin: 0 0 10px; font-size: 28px;">Welcome, ${userName}!</h2>
              <p style="opacity: 0.9; font-size: 16px;">Session initialized. You are the host.</p>
            `;
            overlay.classList.remove('hidden');
            playNotificationSound();
            setTimeout(() => { overlay.classList.add('hidden'); }, 2500);
          }
        }
      }

      state.reconnectAttempts = 0;
      state.joinedOnce = true;
      updateGridLayout();
      return true;

      } catch (error) {
        console.error("Agora Error:", error);
        if (loadingOverlay) loadingOverlay.classList.add('hidden');
        if (opts.silent) {
          // Automatic reconnect: report failure to the caller, which will
          // retry with backoff instead of popping a dialog.
          try { state.client.leave(); } catch (_) {}
          return false;
        }
        if (error.message === "JOIN_TIMEOUT") {
          // Best-effort cleanup of the connection attempt that's still
          // hanging in the background so a retry doesn't collide with it.
          try { state.client.leave(); } catch (_) {}
          showCriticalError(
            "Couldn't connect to the video server after 20 seconds. This usually means the network you're on is blocking Agora's servers " +
            "(school/office wifi and some ad blockers or VPNs are common causes). Try switching networks (e.g. mobile data) or a different device, " +
            "then rejoin. If it keeps happening, ask your network admin to allow agora.io and sd-rtn.com."
          );
        } else if (error.code === "CAN_NOT_GET_GATEWAY_SERVER") {
          showCriticalError("Security Error: Invalid App ID or Token. Please contact support.");
        } else {
          showCriticalError("Connection failed: " + error.message);
        }
        return false;
      }
    }

    async function renewToken(channelName, uid) {
      try {
        const { data, error } = await supabase.functions.invoke('generate-agora-token', {
          body: { channelName, uid }
        });
        
        if (!error && data?.token) {
          await state.client.renewToken(data.token);
          console.log("Token renewed successfully");
        }
      } catch (error) {
        console.error("Token renewal failed:", error);
      }
    }

    function createVideoTile(uid, name, isLocal = false, photoUrl = null) {
      
      const div = document.createElement('div');
      div.className = 'video-tile';
      div.id = `tile-${uid}`;
      
      const placeholder = document.createElement('div');
      placeholder.className = 'video-placeholder';
      
      if (photoUrl) {
        // photoUrl/name ultimately come from other participants' own profile
        // data (full_name / avatar), which they control — escape before
        // dropping into innerHTML so a crafted name/photo URL can't break
        // out of the attribute or inject markup into every other tile.
        const safePhotoUrl = escapeHtml(photoUrl);
        placeholder.innerHTML = `
          <img src="${safePhotoUrl}" style="width: 100%; height: 100%; object-fit: cover; position: absolute; inset: 0; filter: blur(20px); opacity: 0.3;">
          <img src="${safePhotoUrl}" style="width: 80px; height: 80px; border-radius: 50%; object-fit: cover; position: relative; z-index: 1; border: 2px solid rgba(255,255,255,0.2); box-shadow: 0 4px 12px rgba(0,0,0,0.3);">
        `;
      } else {
        const initials = name ? escapeHtml(name.charAt(0).toUpperCase()) : '?';
        placeholder.innerHTML = `<div style="width: 60px; height: 60px; border-radius: 50%; background: rgba(255,255,255,0.1); display: flex; align-items: center; justify-content: center; font-size: 24px; font-weight: bold; color: white;">${initials}</div>`;
      }
      div.appendChild(placeholder);

      const playerContainer = document.createElement('div');
      playerContainer.id = `player-${uid}`;
      playerContainer.style.width = '100%';
      playerContainer.style.height = '100%';
      playerContainer.style.position = 'absolute';
      playerContainer.style.top = '0';
      playerContainer.style.left = '0';
      playerContainer.style.zIndex = '1';
      if (isLocal) playerContainer.style.transform = 'scaleX(-1)';
      
      div.appendChild(playerContainer);

      const nameTag = document.createElement('div');
      nameTag.className = 'name-tag';
      nameTag.style.zIndex = '2';
      nameTag.innerHTML = `<span>${escapeHtml(name)}</span>`;
      if (state.isHost && uid === state.currentUser.id) {
        nameTag.innerHTML += `<span class="host-badge">HOST</span>`;
      }
      div.appendChild(nameTag);

      // Add speaking indicator badge
      const speakingBadge = document.createElement('div');
      speakingBadge.className = 'speaking-indicator';
      speakingBadge.style.display = 'none';
      speakingBadge.innerHTML = '<i class="fas fa-microphone"></i> Speaking';
      div.appendChild(speakingBadge);

      // Add Kick Button for Host
      if (state.isHost && uid !== state.currentUser.id) {
        const kickBtn = document.createElement('button');
        kickBtn.className = 'kick-btn';
        kickBtn.innerHTML = '<i class="fas fa-user-times"></i>';
        kickBtn.title = 'Remove Student';
        kickBtn.style.cssText = `
          position: absolute;
          top: 10px;
          right: 10px;
          width: 32px;
          height: 32px;
          border-radius: 50%;
          background: rgba(255, 59, 48, 0.9);
          color: white;
          border: none;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 20;
          opacity: 0;
          transition: opacity 0.2s ease;
          box-shadow: 0 2px 8px rgba(0,0,0,0.3);
        `;
        
        kickBtn.onclick = (e) => {
          e.stopPropagation();
          removeStudent(uid);
        };
        
        div.appendChild(kickBtn);
        
        // Show on hover
        div.addEventListener('mouseenter', () => { kickBtn.style.opacity = '1'; });
        div.addEventListener('mouseleave', () => { kickBtn.style.opacity = '0'; });
        
        // Always show on mobile
        if (state.isMobile) kickBtn.style.opacity = '1';
      }

      // Track rendered tiles
      state.renderedVideoTiles.add(uid);
      
      return div;
    }

    // ============= LIVE ROSTER =============
    // Agora only tells us about people who PUBLISH, and a student who joins
    // with camera and mic off is a pure viewer, so nobody built a card for
    // them. A presence channel is the class register: everyone who is in the
    // class announces themselves, and everyone draws one card per person.
    // It also carries the lecturer's mic/camera lock, so a student arriving
    // after the lock was set still sees it.
    const ROSTER_TILE_CAP = 60; // keep phones smooth in very large classes; speakers always get a card
    function RS() {
      return state._rs || (state._rs = { map: new Map(), ch: null, gid: null, live: false, wantTrack: false, subscribed: false, hostMeta: null });
    }
    function rosterSelfMeta() {
      const u = state.currentUser || {};
      return {
        name: u.name || 'Student',
        photo: u.photo || null,
        role: state.isHost ? 'host' : 'student',
        micLocked: !!(state.mediaControlLocked || state.hardMuteLock),
        camLocked: !!(state.cameraControlLocked || state.hardCameraLock),
        at: Date.now()
      };
    }
    function startRoster(gid, user, track) {
      const r = RS();
      if (track) r.wantTrack = true;
      if (!r.ch) {
        r.gid = gid;
        r.ch = supabase.channel(`roster_${gid}`, { config: { presence: { key: user.id } } });
        r.ch.on('presence', { event: 'sync' }, onRosterSync);
        r.ch.subscribe((status) => {
          if (status === 'SUBSCRIBED') { r.subscribed = true; rosterTrack(); }
        });
      } else if (track) {
        rosterTrack();
      }
    }
    // Resolves after the first look at the register (or a short timeout), so
    // the join screen knows about a lock before it opens any device.
    function rosterReady(ms) {
      const r = RS();
      if (r.synced) return Promise.resolve();
      return new Promise((res) => { (r.waiters = r.waiters || []).push(res); setTimeout(res, ms); });
    }
    function rosterTrack() {
      const r = RS();
      if (!r.ch || !r.subscribed || !r.wantTrack) return;
      try { r.ch.track(rosterSelfMeta()); } catch (_) {}
    }
    function onRosterSync() {
      const r = RS();
      let st = {};
      try { st = r.ch.presenceState(); } catch (_) {}
      const map = new Map();
      let hostMeta = null;
      Object.keys(st).forEach((id) => {
        const arr = st[id] || [];
        const m = arr[arr.length - 1] || {};
        map.set(String(id), m);
        if (m.role === 'host' && (!hostMeta || String(id) === String(state.hostId))) hostMeta = m;
      });
      r.map = map;
      r.hostMeta = hostMeta;
      r.synced = true;
      if (r.waiters && r.waiters.length) r.waiters.splice(0).forEach(f => f());
      applyHostLocksFromRoster();
      if (typeof refreshPreJoin === 'function') refreshPreJoin();
      if (r.live) { syncRosterTiles(); updateParticipantCount(); }
    }
    function applyHostLocksFromRoster() {
      const r = RS();
      if (state.isHost || !r.hostMeta) return;
      const m = !!r.hostMeta.micLocked, c = !!r.hostMeta.camLocked;
      state.mediaControlLocked = m; state.hardMuteLock = m;
      state.cameraControlLocked = c; state.hardCameraLock = c;
      if (r.live) {
        document.querySelector('[data-action="mic"]')?.classList.toggle('media-locked', m);
        document.querySelector('[data-action="cam"]')?.classList.toggle('media-locked', c);
      }
    }
    function syncRosterTiles() {
      const r = RS();
      const me = String(state.currentUser?.id);
      const container = document.getElementById('video-container');
      if (!container) return;
      let count = container.querySelectorAll(':scope > .video-tile').length;
      r.map.forEach((m, id) => {
        if (id === me || m.role === 'host' || id === String(state.hostId)) return;
        cancelTileRemoval(id);
        if (document.getElementById(`tile-${id}`)) return;
        if (count >= ROSTER_TILE_CAP) return;
        const known = state.students.find(s => String(s.id) === id);
        const name = m.name || known?.name || 'Student';
        const tile = createVideoTile(id, name, false, m.photo || known?.photo || null);
        if (tile) { container.appendChild(tile); count++; updateAttendance({ id, name }); }
      });
      dedupeTiles();
      // Cards of people who left the class (and aren't publishing) go after a short grace.
      container.querySelectorAll(':scope > .video-tile[id^="tile-"]').forEach((el) => {
        const id = el.id.slice(5);
        if (id === me || id === String(state.hostId)) return;
        if (!/^[0-9a-f-]{36}$/i.test(id)) return;
        if (r.map.has(id)) return;
        if ((state.client?.remoteUsers || []).some(u => String(u.uid) === id)) return;
        if (state.leaveTimers.has(id)) return;
        scheduleTileRemoval(id, 3000);
      });
      updateGridLayout();
    }
    window.addEventListener('online', () => setTimeout(rosterTrack, 800));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) rosterTrack(); });

    // ---- Tiles: exactly one per person -------------------------------
    // A person's audio and video arrive as two separate "published" events.
    // Both used to build a tile while waiting for a profile lookup, so
    // each made one: a person with a camera and a mic showed up twice.
    // ensureRemoteTile() is single-flight per uid, and re-checks the DOM
    // right before inserting.
    function ensureRemoteTile(user) {
      const uid = user.uid;
      const existing = document.getElementById(`tile-${uid}`);
      if (existing) { state.remoteUsers[uid] = user; return Promise.resolve(existing); }
      if (state.tileLocks.has(uid)) return state.tileLocks.get(uid);

      const p = (async () => {
        const container = document.getElementById('video-container');
        let name = `User ${String(uid).slice(0, 4)}`;
        let tile = null;
        const isHostUser = (uid === state.hostId);

        if (isHostUser) {
          name = state.hostName || 'Host';
          const placeholder = document.getElementById('host-tile');
          if (placeholder) {
            tile = placeholder;
            tile.id = `tile-${uid}`;
            tile.innerHTML = '';
            const ph = document.createElement('div');
            ph.className = 'video-placeholder';
            ph.innerHTML = '<i class="fas fa-crown" style="font-size: 36px; color: white;"></i>';
            tile.appendChild(ph);
            const playerContainer = document.createElement('div');
            playerContainer.id = `player-${uid}`;
            playerContainer.style.cssText = 'width:100%;height:100%;position:absolute;top:0;left:0;z-index:1;';
            tile.appendChild(playerContainer);
            const nameTag = document.createElement('div');
            nameTag.className = 'name-tag';
            nameTag.style.zIndex = '2';
            nameTag.innerHTML = `<span>${escapeHtml(name)}</span><span class="host-badge">HOST</span>`;
            tile.appendChild(nameTag);
          }
        }

        if (!tile) {
          const student = state.students.find(s => s.id === uid);
          let photo = student?.photo;
          if (student) {
            name = student.name;
          } else {
            try {
              const { data: profile } = await supabase.from('profiles').select('full_name, username, profile_photo').eq('id', uid).single();
              if (profile) {
                name = profile.full_name || profile.username;
                photo = profile.profile_photo;
              }
            } catch (_) {}
          }
          // Someone else may have built it while we waited on the lookup.
          const raced = document.getElementById(`tile-${uid}`);
          if (raced) return raced;
          tile = createVideoTile(uid, name, false, photo);
          if (tile) container.appendChild(tile);
        }

        if (tile) {
          updateAttendance({ id: uid, name });
          state.remoteUsers[uid] = user;
          dedupeTiles();
          updateGridLayout();
        }
        return tile;
      })().finally(() => state.tileLocks.delete(uid));

      state.tileLocks.set(uid, p);
      return p;
    }

    // Safety net: if two tiles with the same id ever exist, keep the one
    // that already has a live video element (else the first) and drop the rest.
    function dedupeTiles() {
      const seen = new Map();
      document.querySelectorAll('#video-container [id^="tile-"]').forEach(el => {
        const prev = seen.get(el.id);
        if (!prev) { seen.set(el.id, el); return; }
        const keep = (el.querySelector('video') && !prev.querySelector('video')) ? el : prev;
        const drop = keep === el ? prev : el;
        if (drop.parentNode) drop.remove();
        seen.set(el.id, keep);
      });
    }

    function scheduleTileRemoval(uid, delay) {
      cancelTileRemoval(uid);
      const t = setTimeout(() => {
        state.leaveTimers.delete(uid);
        // Still in the class (e.g. stopped publishing and went back to being
        // a viewer): the roster says so, keep their card.
        if (RS().map.has(String(uid))) return;
        // They may have come back through a different path; trust the SDK.
        const stillHere = state.client && (state.client.remoteUsers || []).some(u => u.uid === uid && (u.hasVideo || u.hasAudio));
        if (stillHere) return;
        if (state.spotlightUserId === uid && state.spotlightImmune) return;
        document.querySelectorAll(`[id="tile-${uid}"]`).forEach(el => el.remove());
        state.renderedVideoTiles.delete(uid);
        delete state.remoteUsers[uid];
        updateGridLayout();
      }, delay);
      state.leaveTimers.set(uid, t);
    }
    function cancelTileRemoval(uid) {
      const t = state.leaveTimers.get(uid);
      if (t) { clearTimeout(t); state.leaveTimers.delete(uid); }
    }

    // Drop tiles of people who left while *we* were disconnected (the SDK
    // doesn't replay "left" events for that period).
    function pruneStaleTiles() {
      if (!state.client) return;
      const live = new Set((state.client.remoteUsers || []).map(u => String(u.uid)));
      document.querySelectorAll('#video-container [id^="tile-"]').forEach(el => {
        const uid = el.id.slice(5);
        if (uid === String(state.currentUser?.id)) return;
        if (!live.has(uid)) { el.remove(); state.renderedVideoTiles.delete(uid); delete state.remoteUsers[uid]; }
      });
      updateGridLayout();
    }

    // Lets CSS pick a layout that suits the number of people (1, 2, 3, 4, 5-6, 7+).
    // The host menu button sits inside the lecturer's own card, so only the
    // lecturer ever sees it (students never get that tile or this button).
    function placeHostMenu() {
      const btn = document.getElementById('host-tools-toggle');
      if (!btn || !state.isHost || !state.currentUser) return;
      const tile = document.getElementById('host-tile') || document.getElementById(`tile-${state.currentUser.id}`);
      if (tile && btn.parentNode !== tile) tile.appendChild(btn);
    }

    function updateGridLayout() {
      placeHostMenu();
      const c = document.getElementById('video-container');
      if (!c) return;
      const n = c.querySelectorAll(':scope > .video-tile').length;
      c.dataset.count = n >= 13 ? 'many' : String(n);
      document.body.classList.toggle('lg-solo', n <= 1);
    }

    (function watchGrid() {
      const c = document.getElementById('video-container');
      if (c && 'MutationObserver' in window) new MutationObserver(updateGridLayout).observe(c, { childList: true });
      updateGridLayout();
    })();

    async function handleUserPublished(user, mediaType) {
      cancelTileRemoval(user.uid);
      try {
        await state.client.subscribe(user, mediaType);
      } catch (e) {
        console.warn('subscribe failed', user.uid, mediaType, e);
        return;
      }

      const tile = await ensureRemoteTile(user);

      if (mediaType === 'video') {
        if (tile && user.videoTrack) {
          const target = tile.querySelector(`#player-${user.uid}`) || document.getElementById(`player-${user.uid}`);
          if (target) {
            try { user.videoTrack.play(target); } catch (_) { user.videoTrack.play(`player-${user.uid}`); }
          }
        }
      }

      if (mediaType === 'audio') {
        try { user.audioTrack.play(); } catch (_) {}
        if (state.remoteUsers[user.uid]) state.remoteUsers[user.uid].audioTrack = user.audioTrack;
      }
    }


    async function handleUserUnpublished(user, mediaType) {
      console.log(`User ${user.uid} unpublished ${mediaType}`);
      if (mediaType === 'video') {
        const playerContainer = document.getElementById(`player-${user.uid}`);
        if (playerContainer) playerContainer.innerHTML = '';
      }
      
      // Remove from remote users
      if (state.remoteUsers[user.uid]) {
        if (mediaType === 'video') {
          delete state.remoteUsers[user.uid].videoTrack;
        }
        if (mediaType === 'audio') {
          delete state.remoteUsers[user.uid].audioTrack;
        }
      }
    }

    function updateNetworkUI(quality) {
      const icon = document.querySelector('.fa-signal');
      const text = document.querySelector('.fa-signal + span');
      
      if (quality <= 2) {
        icon.style.color = 'var(--accent-green)';
        text.textContent = 'HD';
      } else if (quality <= 4) {
        icon.style.color = 'var(--accent-yellow)';
        text.textContent = 'Weak';
      } else {
        icon.style.color = 'var(--red)';
        text.textContent = 'Bad';
      }
    }

    // ============= SPEAKING DETECTION =============
    function updateSpeakingIndicator(uid) {
      // Remove previous speaking indicator from all tiles
      document.querySelectorAll('.speaking-indicator').forEach(badge => {
        badge.style.display = 'none';
      });

      if (!uid) return;

      // Show speaking indicator on current speaker's tile
      const speakingBadge = document.querySelector(`#tile-${uid} .speaking-indicator`);
      if (speakingBadge) {
        speakingBadge.style.display = 'flex';
      }

      state.currentSpeaker = uid;

      // Auto-hide after 5 seconds of no speech
      if (state.speakersTimeout) clearTimeout(state.speakersTimeout);
      state.speakersTimeout = setTimeout(() => {
        if (state.currentSpeaker === uid) {
          const badge = document.querySelector(`#tile-${uid} .speaking-indicator`);
          if (badge) badge.style.display = 'none';
          state.currentSpeaker = null;
        }
      }, 5000);
    }

    // Start monitoring for speaking
    function startSpeakingDetection() {
      // Monitor local audio track volume
      if (state.localAudioTrack) {
        setInterval(async () => {
          try {
            const audioLevel = await state.localAudioTrack.getVolumeLevel();
            if (audioLevel > 50 && state.isMicOn) {
              updateSpeakingIndicator(state.currentUser.id);
            }
          } catch (e) {
            // Volume detection not supported on this track
          }
        }, 300);
      }

      // Monitor remote users' audio - use volume meter approach
      setInterval(() => {
        if (!state.client) return;

        const remoteAudioStatsList = state.client.getRTCStats().audio?.remoteAudio || [];
        
        if (remoteAudioStatsList && remoteAudioStatsList.length > 0) {
          let maxVolume = 0;
          let speakingUid = null;

          remoteAudioStatsList.forEach(stat => {
            // Check if audio is being received
            const volume = stat.receiveLevel || 0;
            const bytesReceived = stat.bytesReceived || 0;
            
            if (volume > maxVolume || (bytesReceived > 0 && volume > 10)) {
              maxVolume = volume;
              speakingUid = stat.uid;
            }
          });

          if (maxVolume > 0 && speakingUid) {
            updateSpeakingIndicator(speakingUid);
          }
        }
      }, 300);
    }

    // ============= WAITING ROOM LOGIC =============
    function showWaitingForHostOverlay(gid, user) {
      console.log('[Waiting Room] Showing waiting for host overlay');
      const overlay = document.getElementById('waiting-room-overlay');
      const loadingOverlay = document.getElementById('loading-overlay');
      
      if (!overlay) {
        console.error('[ERROR] waiting-room-overlay element not found!');
        return;
      }
      
      // Completely hide the loading overlay
      if (loadingOverlay) {
        loadingOverlay.classList.add('hidden');
        loadingOverlay.style.display = 'none';
        loadingOverlay.style.visibility = 'hidden';
        loadingOverlay.style.opacity = '0';
        loadingOverlay.style.pointerEvents = 'none';
        console.log('[Waiting Room] Loading overlay hidden');
      }
      
      // Show waiting overlay
      overlay.classList.remove('hidden');
      overlay.style.display = 'flex';
      overlay.style.pointerEvents = 'auto';
      overlay.style.visibility = 'visible';
      overlay.style.opacity = '1';
      console.log('[Waiting Room] Overlay shown with display:', overlay.style.display);
      
      // Update text elements - with null checks
      const titleEl = document.getElementById('waiting-title');
      const messageEl = document.getElementById('waiting-message');
      const joinBtn = document.getElementById('request-join-btn');
      const spinnerEl = document.getElementById('waiting-spinner');
      
      if (titleEl) titleEl.textContent = "Waiting for Host to Start";
      if (messageEl) messageEl.textContent = "The host has not started this class session yet. Please wait for the host to begin. You will be automatically notified when the class starts.";
      if (joinBtn) joinBtn.style.display = 'none';
      if (spinnerEl) spinnerEl.style.display = 'block';
      
      console.log('[Waiting Room] Elements updated:', { titleEl, messageEl, joinBtn, spinnerEl });
      
      let startPollInterval;

      const channel = supabase.channel(`waiting_start_${gid}`)
        .on('postgres_changes', { 
          event: 'INSERT', 
          schema: 'public', 
          table: 'meeting_requests', 
          filter: `group_id=eq.${gid}`
        }, (payload) => {
          if (payload.new.status === 'host_active') {
            console.log('[Waiting Room] Host started - handleClassStart triggered');
            handleClassStart();
          }
        })
        .subscribe();

      // Polling fallback to check if class started (Every 2s for faster detection)
      startPollInterval = setInterval(async () => {
        const { data: hostActive } = await supabase
          .from('meeting_requests')
          .select('id')
          .eq('group_id', gid)
          .eq('status', 'host_active')
          .maybeSingle();
          
        if (hostActive) {
          console.log('[Waiting Room] Host detected via polling - handleClassStart triggered');
          handleClassStart();
        }
      }, 2000);

      async function handleClassStart() {
        console.log('[Waiting Room] handleClassStart - host has started');
        if (startPollInterval) clearInterval(startPollInterval);
        supabase.removeChannel(channel);

        // Show transition message
        const titleEl = document.getElementById('waiting-title');
        const messageEl = document.getElementById('waiting-message');
        if (titleEl) titleEl.textContent = "Class is Starting";
        if (messageEl) messageEl.textContent = "The host has started the class. Processing your entry...";

        setTimeout(() => {
          // Setup canvas before entering class
          resizeCanvas();
          window.addEventListener('resize', resizeCanvas);
          // Student will now proceed directly to class setup
          // Pass isAutoJoin=true to skip manual approval request requirement
          checkWaitingRoom(gid, user, () => completeSessionSetup(gid, user), true);
        }, 1000);
      }
    }

    async function checkWaitingRoom(gid, user, onApproved, isAutoJoin = false) {
      console.log('[checkWaitingRoom] Starting - isAutoJoin:', isAutoJoin);
      
      // SPECIAL CASE: If isAutoJoin is true, host has started, proceed immediately without waiting for approval
      if (isAutoJoin) {
        console.log('[checkWaitingRoom] Auto-join mode - proceeding directly to class');
        const overlay = document.getElementById('waiting-room-overlay');
        if (overlay) {
          overlay.style.display = 'flex';
          
          // Show welcome message
          const titleEl = document.getElementById('waiting-title');
          const messageEl = document.getElementById('waiting-message');
          if (titleEl) titleEl.textContent = "Joining Class";
          if (messageEl) messageEl.textContent = "Welcome to the class!";
          
          showApprovalWelcome(overlay, user);
          
          setTimeout(() => {
            overlay.classList.add('hidden');
            overlay.style.display = 'none';
            onApproved();
            showNotification('Successfully joined the class', 'check');
          }, 2000);
        } else {
          onApproved();
        }
        return true;
      }
      
      // NORMAL FLOW: Check if host is active before proceeding
      let hostActiveList = null;
      let hostCheckRetries = 0;
      const maxHostCheckRetries = 3;
      
      while (hostCheckRetries < maxHostCheckRetries && !hostActiveList) {
        try {
          const { data: result, error } = await supabase
            .from('meeting_requests')
            .select('id')
            .eq('group_id', gid)
            .eq('status', 'host_active')
            .limit(1);
          
          if (error) {
            console.error('[checkWaitingRoom] Error checking host active:', error);
          } else {
            hostActiveList = result;
          }
        } catch (e) {
          console.error('[checkWaitingRoom] Exception checking host active:', e);
        }
        
        if (!hostActiveList || hostActiveList.length === 0) {
          hostCheckRetries++;
          console.log('[checkWaitingRoom] Host check attempt', hostCheckRetries);
          if (hostCheckRetries < maxHostCheckRetries) {
            await new Promise(r => setTimeout(r, 300));
          }
        }
      }
      
      const hostActive = hostActiveList && hostActiveList.length > 0;
      console.log('[checkWaitingRoom] Host active check:', hostActive, { hostCheckRetries });
      
      if (!hostActive) {
        // Host hasn't started yet, go back to waiting
        console.warn('[checkWaitingRoom] Host not active, student cannot proceed');
        showWaitingForHostOverlay(gid, user);
        return false;
      }

      // Reset overlay text
      const overlay = document.getElementById('waiting-room-overlay');
      const titleEl = document.getElementById('waiting-title');
      const messageEl = document.getElementById('waiting-message');
      const joinBtn = document.getElementById('request-join-btn');
      const spinnerEl = document.getElementById('waiting-spinner');
      
      if (titleEl) titleEl.textContent = "Joining Class";
      if (messageEl) messageEl.textContent = "Verifying entry permissions...";
      if (joinBtn) joinBtn.style.display = 'none';
      if (spinnerEl) spinnerEl.style.display = 'block';

      let { data: request } = await supabase
        .from('meeting_requests')
        .select('*')
        .eq('group_id', gid)
        .eq('user_id', user.id)
        .maybeSingle();
      
      console.log('[checkWaitingRoom] Initial request:', request);

      // AUTO-APPROVE: If host is active and student has no existing request, auto-approve them
      if (!request && hostActive) {
        try {
          console.log('[checkWaitingRoom] Host is active - auto-approving student');
          const { data: newReq, error } = await supabase.from('meeting_requests').insert({
            group_id: gid,
            user_id: user.id,
            user_name: getUserDisplayName(user, 'Student'),
            status: 'approved'
          }).select().single();
          
          if (error) {
            console.error('[checkWaitingRoom] Insert error:', error);
          } else {
            request = newReq;
            state.promotedSpeakers.add(user.id);
            console.log('[checkWaitingRoom] Student auto-approved:', request);
          }
        } catch (e) {
          console.error("[checkWaitingRoom] Auto-approve failed:", e);
        }
      }

      // Check if already approved (or just auto-approved)
      if (request?.status === 'approved') {
        console.log('[checkWaitingRoom] Student approved - proceeding immediately');
        // Show welcome and proceed
        if (overlay) {
          showApprovalWelcome(overlay, user);
          setTimeout(() => {
            if (overlay) overlay.classList.add('hidden');
            onApproved();
            showNotification('Successfully joined the class', 'check');
          }, 2000);
        } else {
          onApproved();
        }
        return true;
      }
      
      const overlayEl = document.getElementById('waiting-room-overlay');
      if (overlayEl) overlayEl.classList.remove('hidden');

      // If host is active and student hasn't been approved yet, it means they're waiting for manual review
      // (not auto-approved because they had a previous rejected request)
      // NEVER show "Ready to Join" button when host is already active - auto-approving handles that
      if (!request && hostActive) {
        // This shouldn't happen as auto-approve above should have created an approved request
        console.warn('[Safety Check] No request but host is active - this is unexpected');
        if (titleEl) titleEl.textContent = "Joining Class";
        if (messageEl) messageEl.textContent = "Processing your entry...";
        if (joinBtn) joinBtn.style.display = 'none';
        if (spinnerEl) spinnerEl.style.display = 'block';
        return false;
      }

      // MANUAL REQUEST MODE: Only show when host hasn't started yet
      if (!request && !hostActive) {
        // No existing request and host hasn't started - show the manual button
        if (titleEl) titleEl.textContent = "Ready to Join";
        if (messageEl) messageEl.textContent = "Click 'Request to Join' to notify the host. They will review your request.";
        if (joinBtn) joinBtn.style.display = 'block';
        if (spinnerEl) spinnerEl.style.display = 'none';
        return false;
      }

      // For pending or rejected requests, set up polling to monitor for approval changes
      let pollInterval;
      let joined = false;

      const channel = supabase.channel(`waiting_${user.id}`)
        .on('postgres_changes', { 
          event: 'UPDATE', 
          schema: 'public', 
          table: 'meeting_requests', 
          filter: `user_id=eq.${user.id}`
        }, (payload) => {
          handleStatusChange(payload.new.status);
        })
        .subscribe();

      // Polling fallback (Every 3 seconds)
      pollInterval = setInterval(async () => {
        const { data: current } = await supabase
          .from('meeting_requests')
          .select('status')
          .eq('group_id', gid)
          .eq('user_id', user.id)
          .maybeSingle();
        
        if (current) handleStatusChange(current.status);
      }, 3000);

      function handleStatusChange(status) {
        if (joined) return;
        
        if (status === 'approved') {
          joined = true;
          
          // Clean up monitoring
          if (pollInterval) clearInterval(pollInterval);
          supabase.removeChannel(channel);
          
          // Show welcoming message and transition to class
          showApprovalWelcome(overlay, user);
          
          setTimeout(() => {
            overlay.classList.add('hidden');
            overlay.style.display = 'none';
            onApproved();
            showNotification('Successfully joined the class', 'check');
          }, 3500);
        } else if (status === 'rejected') {
          joined = true;
          if (pollInterval) clearInterval(pollInterval);
          supabase.removeChannel(channel);
          showNotification('Access denied - you were not approved to join.', 'end');
          setTimeout(() => { window.location.href = exitDestination(false); }, 2000);
        }
      }

      // Handle different request statuses
      if (request?.status === 'rejected') {
        // Previous request was rejected - show button to retry
        if (titleEl) titleEl.textContent = "Request Denied";
        if (messageEl) messageEl.textContent = "Your previous request was denied. Try again or contact the host.";
        if (joinBtn) {
          joinBtn.style.display = 'block';
          joinBtn.textContent = 'Try Again';
        }
        if (spinnerEl) spinnerEl.style.display = 'none';
        return false;
      } else if (request?.status === 'pending') {
        // Request already pending - show waiting message
        if (titleEl) titleEl.textContent = "Request Pending";
        if (messageEl) messageEl.textContent = "Your request has been sent. Waiting for host approval...";
        if (joinBtn) joinBtn.style.display = 'none';
        if (spinnerEl) spinnerEl.style.display = 'block';
      }

      return false;
    }

    function setupHostWaitingRoom(gid) {
      fetchPendingRequests(gid);
      
      supabase.channel(`host_waiting_room_${gid}`)
        .on('postgres_changes', {
          event: '*',
          schema: 'public',
          table: 'meeting_requests',
          filter: `group_id=eq.${gid}`
        }, (payload) => {
          console.log('Waiting room update:', payload);
          fetchPendingRequests(gid);
        })
        .subscribe();

      // Polling fallback for host (Every 5 seconds)
      state.waitingRoomInterval = setInterval(() => {
        fetchPendingRequests(gid);
      }, 5000);
    }



    async function fetchPendingRequests(gid) {
      const { data: requests } = await supabase
        .from('meeting_requests')
        .select('*')
        .eq('group_id', gid)
        .eq('status', 'pending')
        .neq('user_id', state.currentUser.id)
        .order('created_at', { ascending: true });
      
      let newData = requests || [];

      if (newData.length > 0) {
        const userIds = newData.map(r => r.user_id);
        const { data: profiles } = await supabase
          .from('profiles')
          .select('id, profile_photo')
          .in('id', userIds);
        
        if (profiles) {
          newData = newData.map(req => {
            const profile = profiles.find(p => p.id === req.user_id);
            return { ...req, profile_photo: profile?.profile_photo };
          });
        }
      }
      
      if (newData.length > state.waitingStudents.length) {
        playNotificationSound();
        showNotification('New student in waiting room', 'user');
      }
      
      state.waitingStudents = newData;
      updateWaitingRoomUI();
    }

    function updateWaitingRoomUI() {
      const badge = document.getElementById('waiting-room-badge');
      const list = document.getElementById('waiting-list');
      const acceptAllBtn = document.getElementById('accept-all-btn');
      
      if (state.waitingStudents.length > 0) {
        badge.textContent = state.waitingStudents.length;
        badge.style.display = 'flex';
        if (acceptAllBtn) acceptAllBtn.style.display = 'block';
      } else {
        badge.style.display = 'none';
        if (acceptAllBtn) acceptAllBtn.style.display = 'none';
      }

      list.innerHTML = state.waitingStudents.length === 0 ? '<div style="padding:20px; text-align:center; opacity:0.7;">No pending requests</div>' : '';

      state.waitingStudents.forEach(req => {
        const div = document.createElement('div');
        div.className = 'waiting-list-item';
        
        const initials = (req.user_name || 'S').charAt(0).toUpperCase();
        const avatarHtml = req.profile_photo 
          ? `<img src="${req.profile_photo}" style="width:32px; height:32px; border-radius:50%; object-fit:cover; margin-right:10px; border: 1px solid var(--glass-border);">`
          : `<div style="width:32px; height:32px; border-radius:50%; background:linear-gradient(135deg, var(--accent-blue), var(--accent-purple)); color:white; display:flex; align-items:center; justify-content:center; margin-right:10px; font-size:14px; font-weight:bold;">${initials}</div>`;

        div.innerHTML = `
          <div style="display:flex; align-items:center;">${avatarHtml}<span style="font-weight:500;">${req.user_name}</span></div>
          <div class="waiting-actions">
            <button class="approve-btn" onclick="approveStudent('${req.id}', '${req.user_id}')"><i class="fas fa-check"></i></button>
            <button class="reject-btn" onclick="rejectStudent('${req.id}')"><i class="fas fa-times"></i></button>
          </div>
        `;
        list.appendChild(div);
      });
    }

    async function approveStudent(id, userId) {
      console.log('Approving student:', id);
      try {
        const { error } = await supabase.from('meeting_requests').update({ status: 'approved' }).eq('id', id);
        if (error) throw error;
        
        // Add to promoted speakers
        state.promotedSpeakers.add(userId);
        
        // Notify student they are now a speaker
        if (state.channel) {
          state.channel.send({
            type: 'broadcast',
            event: 'promote-speaker',
            payload: { userId }
          });
        }
        
        state.waitingStudents = state.waitingStudents.filter(s => s.id !== id);
        updateWaitingRoomUI();
        showNotification('Student admitted as speaker', 'check');
      } catch (error) {
        console.error('Error approving student:', error);
        showNotification('Failed to approve request', 'end');
      }
    }

    async function rejectStudent(id) {
      console.log('Rejecting student:', id);
      try {
        const { error } = await supabase.from('meeting_requests').update({ status: 'rejected' }).eq('id', id);
        if (error) throw error;
        
        state.waitingStudents = state.waitingStudents.filter(s => s.id !== id);
        updateWaitingRoomUI();
        showNotification('Request denied', 'info');
      } catch (error) {
        console.error('Error rejecting student:', error);
        showNotification('Failed to reject request', 'end');
      }
    }

    async function removeStudent(userId) {
      showConfirmationModal(
        'Remove Student?',
        'Are you sure you want to remove this student from the meeting?',
        async () => {
          const gid = new URLSearchParams(window.location.search).get('groupId');
      
          try {
            const { error } = await supabase
              .from('meeting_requests')
              .update({ status: 'rejected' })
              .eq('group_id', gid)
              .eq('user_id', userId);
              
            if (error) throw error;
            
            // Remove from promoted speakers
            state.promotedSpeakers.delete(userId);
            
            showNotification('Student removed', 'info');
          } catch (error) {
            console.error('Error removing student:', error);
            showNotification('Failed to remove student', 'end');
          }
        }
      );
    }

    async function approveAllStudents() {
      if (state.waitingStudents.length === 0) return;
      
      const ids = state.waitingStudents.map(s => s.id);
      const userIds = state.waitingStudents.map(s => s.user_id);
      console.log('Approving all students:', ids);
      
      try {
        const { error } = await supabase.from('meeting_requests').update({ status: 'approved' }).in('id', ids);
        if (error) throw error;
        
        // Add all to promoted speakers
        userIds.forEach(userId => state.promotedSpeakers.add(userId));
        
        // Notify all students
        if (state.channel) {
          userIds.forEach(userId => {
            state.channel.send({
              type: 'broadcast',
              event: 'promote-speaker',
              payload: { userId }
            });
          });
        }
        
        state.waitingStudents = [];
        updateWaitingRoomUI();
        showNotification('All students admitted as speakers', 'check');
      } catch (error) {
        console.error('Error approving all students:', error);
        showNotification('Failed to approve requests', 'end');
      }
    }

    async function resetAllRequests() {
      showConfirmationModal(
        'Reset Waiting Room?',
        'Are you sure you want to reset all waiting room requests? This will require all students to be re-admitted.',
        async () => {
          const gid = new URLSearchParams(window.location.search).get('groupId');

          try {
            const { error } = await supabase
              .from('meeting_requests')
              .update({ status: 'pending' })
              .eq('group_id', gid)
              .neq('user_id', state.currentUser.id)
              .neq('status', 'host_active');

            if (error) throw error;
            showNotification('All student requests reset to pending.', 'info');
            fetchPendingRequests(gid);
          } catch (error) {
            console.error('Error resetting requests:', error);
            showNotification('Failed to reset requests.', 'end');
          }
        }
      );
    }

    function openWaitingRoom() { 
      if (!state.isHost) {
        showNotification('Only host can access waiting room', 'info');
        return;
      }
      waitingRoomModal.style.display = 'flex'; 
    }
    
    function closeWaitingRoomModal() { waitingRoomModal.style.display = 'none'; }

    function updateLoadingStatus(text) {
      if (loadingStatus) loadingStatus.textContent = text;
    }

    // ============= MANUAL JOIN REQUEST =============
    function showApprovalWelcome(overlay, user) {
      // Ensure overlay is visible
      overlay.classList.remove('hidden');
      overlay.style.display = 'flex';
      
      const content = overlay.querySelector('.waiting-content');
      if (content) {
        const userName = getUserDisplayName(user, 'Student');
        const profilePhoto = user.user_metadata.avatar_url || null;
        const profileImg = profilePhoto ? `<img src="${profilePhoto}" style="width: 80px; height: 80px; border-radius: 50%; object-fit: cover; margin-bottom: 20px; border: 3px solid var(--accent-green);">` : `<div style="width: 80px; height: 80px; border-radius: 50%; background: linear-gradient(135deg, var(--accent-blue), var(--accent-purple)); display: flex; align-items: center; justify-content: center; margin: 0 auto 20px; font-size: 32px; font-weight: 600;">${userName.charAt(0).toUpperCase()}</div>`;
        
        content.innerHTML = `
          ${profileImg}
          <i class="fas fa-check-circle" style="font-size: 48px; color: var(--accent-green); margin-bottom: 15px; position: absolute; bottom: 240px; right: 40px;"></i>
          <h2 style="margin: 0 0 10px; font-size: 28px;">Welcome, ${userName}!</h2>
          <p style="opacity: 0.9; font-size: 16px;">Your request has been approved. Entering class...</p>
        `;
      }
      playNotificationSound();
    }

    async function submitJoinRequest() {
      const gid = new URLSearchParams(window.location.search).get('groupId');
      const btn = document.getElementById('request-join-btn');
      
      if (!gid || !state.currentUser) {
        showNotification('Error: Unable to submit request', 'error');
        return;
      }

      try {
        btn.disabled = true;
        btn.textContent = 'Sending...';

        const { data: existingRequest } = await supabase
          .from('meeting_requests')
          .select('*')
          .eq('group_id', gid)
          .eq('user_id', state.currentUser.id)
          .maybeSingle();

        if (existingRequest?.status === 'pending') {
          showNotification('Request already sent. Waiting for approval...', 'info');
          btn.disabled = false;
          btn.textContent = 'Request to Join';
          return;
        }

        if (existingRequest?.status === 'rejected') {
          // Update rejected request to pending
          const { error } = await supabase
            .from('meeting_requests')
            .update({ status: 'pending', created_at: new Date().toISOString() })
            .eq('id', existingRequest.id);

          if (error) throw error;
        } else {
          // Create new request
          const { error } = await supabase.from('meeting_requests').insert({
            group_id: gid,
            user_id: state.currentUser.id,
            user_name: state.currentUser.name,
            status: 'pending'
          });

          if (error) throw error;
        }

        // Update UI to show waiting state
        const titleEl = document.getElementById('waiting-title');
        const messageEl = document.getElementById('waiting-message');
        const joinBtn = document.getElementById('request-join-btn');
        const spinnerEl = document.getElementById('waiting-spinner');
        
        if (titleEl) titleEl.textContent = "Request Sent";
        if (messageEl) messageEl.textContent = "Your request has been sent. Waiting for host approval...";
        if (joinBtn) joinBtn.style.display = 'none';
        if (spinnerEl) spinnerEl.style.display = 'block';

        showNotification('Join request sent to host', 'check');
      } catch (error) {
        console.error('Error submitting join request:', error);
        showNotification('Failed to send request', 'error');
        btn.disabled = false;
        btn.textContent = 'Request to Join';
      }
    }

    function showCriticalError(msg) {
      document.getElementById('error-message').textContent = msg;
      document.getElementById('error-modal').style.display = 'flex';
    }

    // ============= JOIN SCREEN (camera / mic choice) =============
    // Everybody picks camera and mic before entering. If the lecturer has
    // locked them, that row shows as locked and the person still joins.
    function pjState() { return state._pj || (state._pj = { cam: false, mic: false, busy: false, camErr: '', micErr: '' }); }
    function pjLocks() {
      return {
        cam: !state.isHost && !!(state.cameraControlLocked || state.hardCameraLock),
        mic: !state.isHost && !!(state.mediaControlLocked || state.hardMuteLock)
      };
    }
    function pjExplain(e, kind) {
      const code = e && (e.code || e.name || '');
      if (/PERMISSION_DENIED|NotAllowed/i.test(code)) return 'Blocked. Allow access in your browser to use it.';
      if (/NOT_READABLE|NotReadable/i.test(code)) return 'In use by another app.';
      return kind === 'cam' ? 'No camera found.' : 'No microphone found.';
    }
    function refreshPreJoin() {
      const modal = document.getElementById('device-settings-modal');
      const pj = state._pj;
      if (!modal || !pj || modal.style.display === 'none') return;
      const lock = pjLocks();
      [['cam', 'Camera'], ['mic', 'Microphone']].forEach(([k, label]) => {
        const btn = document.getElementById('pj-' + k);
        const sub = document.getElementById('pj-' + k + '-sub');
        if (!btn || !sub) return;
        const on = !!pj[k] && !lock[k];
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        btn.classList.toggle('on', on);
        btn.disabled = lock[k] || pj.busy;
        const icon = btn.closest('.pj-row')?.querySelector('.pj-ico i');
        if (icon) icon.className = 'fas ' + (k === 'cam' ? (on ? 'fa-video' : 'fa-video-slash') : (on ? 'fa-microphone' : 'fa-microphone-slash'));
        btn.closest('.pj-row')?.classList.toggle('locked', lock[k]);
        sub.textContent = lock[k] ? 'Locked by your lecturer for this class. You can still join.'
          : pj[k + 'Err'] ? pj[k + 'Err'] : on ? 'On' : 'Off';
      });
      const off = document.getElementById('pj-off');
      const showVideo = pj.cam && !lock.cam && !!state.localVideoTrack;
      if (off) off.style.display = showVideo ? 'none' : 'flex';
      const offText = document.getElementById('pj-off-text');
      if (offText) offText.textContent = lock.cam ? 'Camera locked by your lecturer' : 'Camera is off';
    }
    async function pjAcquire(kind) {
      const pj = pjState();
      pj.busy = true; refreshPreJoin();
      try {
        if (kind === 'cam' && !state.localVideoTrack) {
          state.localVideoTrack = await AgoraRTC.createCameraVideoTrack(state.selectedCamId ? { cameraId: state.selectedCamId } : {});
        }
        if (kind === 'mic' && !state.localAudioTrack) {
          state.localAudioTrack = await AgoraRTC.createMicrophoneAudioTrack(state.selectedMicId ? { microphoneId: state.selectedMicId } : {});
        }
        pj[kind + 'Err'] = '';
        await pjFillDevices();
        return true;
      } catch (e) {
        pj[kind + 'Err'] = pjExplain(e, kind);
        return false;
      } finally {
        pj.busy = false;
      }
    }
    async function pjToggle(kind) {
      const pj = pjState();
      if (pj.busy || pjLocks()[kind]) return;
      const track = kind === 'cam' ? state.localVideoTrack : state.localAudioTrack;
      if (pj[kind]) {
        pj[kind] = false;
        try { if (track) await track.setEnabled(false); } catch (_) {}
      } else {
        const ok = await pjAcquire(kind);
        pj[kind] = ok;
        const t = kind === 'cam' ? state.localVideoTrack : state.localAudioTrack;
        if (ok && t) {
          try { await t.setEnabled(true); } catch (_) {}
          if (kind === 'cam') { try { t.play('local-preview'); } catch (_) {} }
        }
      }
      refreshPreJoin();
    }
    async function pjFillDevices() {
      try {
        const devices = await AgoraRTC.getDevices();
        const cams = devices.filter(d => d.kind === 'videoinput');
        const mics = devices.filter(d => d.kind === 'audioinput');
        const camSelect = document.getElementById('camera-select');
        const micSelect = document.getElementById('mic-select');
        if (camSelect) {
          camSelect.innerHTML = cams.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || 'Camera ' + (i + 1))}</option>`).join('');
          const cur = state.localVideoTrack?.getMediaStreamTrack?.()?.getSettings?.().deviceId;
          if (cur) camSelect.value = cur;
        }
        if (micSelect) {
          micSelect.innerHTML = mics.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || 'Microphone ' + (i + 1))}</option>`).join('');
          const cur = state.localAudioTrack?.getMediaStreamTrack?.()?.getSettings?.().deviceId;
          if (cur) micSelect.value = cur;
        }
      } catch (_) {}
    }
    async function openDeviceSettingsModal(gid, user) {
      const modal = document.getElementById('device-settings-modal');
      const loadingOverlay = document.getElementById('loading-overlay');
      const joinBtn = document.getElementById('join-btn');

      loadingOverlay.classList.add('hidden');
      modal.style.display = 'flex';

      // Listen to the class register now: it tells us whether the lecturer
      // has locked the mic or camera before this person joins.
      startRoster(gid, user, false);

      const pj = pjState();
      pj.cam = true; pj.mic = !!state.isHost; pj.camErr = ''; pj.micErr = '';

      const av = document.getElementById('pj-avatar');
      if (av) {
        av.textContent = '';
        if (state.currentUser?.photo) {
          const img = document.createElement('img');
          img.src = state.currentUser.photo; img.alt = '';
          av.appendChild(img);
        } else {
          av.textContent = (state.currentUser?.name || '?').trim().charAt(0).toUpperCase() || '?';
        }
      }

      document.getElementById('pj-cam').onclick = () => pjToggle('cam');
      document.getElementById('pj-mic').onclick = () => pjToggle('mic');
      const camSelect = document.getElementById('camera-select');
      const micSelect = document.getElementById('mic-select');
      camSelect.onchange = async (e) => {
        state.selectedCamId = e.target.value;
        if (state.localVideoTrack) { try { await state.localVideoTrack.setDevice(state.selectedCamId); } catch (_) { showNotification('Could not switch camera', 'error'); } }
      };
      micSelect.onchange = async (e) => {
        state.selectedMicId = e.target.value;
        if (state.localAudioTrack) { try { await state.localAudioTrack.setDevice(state.selectedMicId); } catch (_) { showNotification('Could not switch microphone', 'error'); } }
      };

      refreshPreJoin();
      await rosterReady(1500);
      // Camera starts on (students can switch it off right here); the mic is
      // only asked for when somebody turns it on, except for the lecturer.
      if (!pjLocks().cam) {
        const ok = await pjAcquire('cam');
        pj.cam = ok;
        if (ok && state.localVideoTrack) { try { await state.localVideoTrack.setEnabled(true); state.localVideoTrack.play('local-preview'); } catch (_) {} }
      } else {
        pj.cam = false;
      }
      if (state.isHost && !pjLocks().mic) {
        pj.mic = await pjAcquire('mic');
        if (pj.mic && state.localAudioTrack) { try { await state.localAudioTrack.setEnabled(true); } catch (_) {} }
      }
      refreshPreJoin();

      joinBtn.disabled = false;
      joinBtn.onclick = async () => {
        if (joinBtn.disabled) return;
        joinBtn.disabled = true;
        const lock = pjLocks();
        const wantCam = !!(pj.cam && !lock.cam && state.localVideoTrack);
        const wantMic = !!(pj.mic && !lock.mic && state.localAudioTrack);
        state.isCameraOn = wantCam;
        state.isMicOn = wantMic;
        if (!state.isHost) {
          // Release any device the person chose to leave off.
          if (!wantCam && state.localVideoTrack) { try { state.localVideoTrack.stop(); state.localVideoTrack.close(); } catch (_) {} state.localVideoTrack = null; }
          if (!wantMic && state.localAudioTrack) { try { state.localAudioTrack.stop(); state.localAudioTrack.close(); } catch (_) {} state.localAudioTrack = null; }
        }
        modal.style.display = 'none';
        loadingOverlay.classList.remove('hidden');
        const ok = await initAgora(gid, user.id, getUserDisplayName(user, 'User'));
        joinBtn.disabled = false;
        if (ok === false) return;
        const r = RS();
        r.live = true;
        startRoster(gid, user, true);
        rosterTrack();
        onRosterSync();
        if (state.isMicOn) { try { startSpeechRecognition(); } catch (_) {} }
        if (!state.isHost && state.isMicOn && state.channel) {
          state.channel.send({ type: 'broadcast', event: 'student-mic-change', payload: { userId: state.currentUser.id, isMicOn: true } });
        }
      };
    }

    // ============= SESSION SETUP =============
    async function completeSessionSetup(gid, user) {
        // SAFETY CHECK: Verify host is still active before entering class
        const { data: hostCheck } = await supabase
          .from('meeting_requests')
          .select('status')
          .eq('group_id', gid)
          .eq('status', 'host_active')
          .limit(1);
        
        if (!hostCheck || hostCheck.length === 0) {
          // Host is not active, show waiting overlay again
          showWaitingForHostOverlay(gid, user);
          return;
        }
        
        const { data: members } = await supabase
          .from('group_members')
          .select('user_id, profiles(full_name, username, profile_photo)')
          .eq('group_id', gid);

        if (members) {
          state.students = members
            .filter(m => m.user_id !== user.id)
            .map((m, i) => ({
              id: m.user_id,
              name: m.profiles?.full_name || m.profiles?.username || `User ${i}`,
              photo: m.profiles?.profile_photo,
              role: 'student'
            }));
        }

        state.channel = supabase.channel(`grp_${gid}`)
          .on('postgres_changes', {
            event: 'INSERT',
            schema: 'public',
            table: 'live_meeting_messages',
            filter: `group_id=eq.${gid}`
          }, (payload) => {
            const msg = payload.new;
            const isSelf = msg.sender_id === user.id;
            addMessage(msg.content, msg.sender_name, isSelf, false, msg.created_at, msg.id);
          })
          .on('broadcast', { event: 'caption' }, (payload) => {
            if (!state.captionsEnabled) return;
            showCaption(payload.payload.name, payload.payload.text);
          })
          .on('broadcast', { event: 'spotlight' }, (payload) => {
            // SPOTLIGHT IMMUNITY: Only change when explicitly broadcast
            state.spotlightUserId = payload.payload.spotlightUserId;
            state.spotlightImmune = payload.payload.immune || true;
            toggleSpotlightUI(payload.payload.active);
          })
          .on('broadcast', { event: 'whiteboard-toggle' }, (payload) => {
            // Ignore if this toggle originated from ourselves (check userId for both activation and deactivation)
            if (payload.payload.userId === state.currentUser.id) return;

            const ownerId = payload.payload.ownerId || null;
            if (payload.payload.active) {
              state.isWhiteboardActive = true;
              state.whiteboardOwnerId = ownerId;
              whiteboardOverlay.classList.add('active');
              // Only show tools for the owner
              if (state.whiteboardOwnerId === state.currentUser.id) {
                whiteboardTools.classList.add('active');
              } else {
                whiteboardTools.classList.remove('active');
              }
              resizeCanvas();
              // Render initial state
              const commands = payload.payload.drawingCommands || [];
              commands.forEach(cmd => {
                ctx.beginPath();
                ctx.moveTo(cmd.fromX, cmd.fromY);
                ctx.lineTo(cmd.toX, cmd.toY);
                ctx.strokeStyle = cmd.color;
                ctx.lineWidth = cmd.lineWidth;
                ctx.lineCap = 'round';
                if (cmd.tool === 'eraser') {
                  ctx.globalCompositeOperation = 'destination-out';
                }
                ctx.stroke();
                if (cmd.tool === 'eraser') {
                  ctx.globalCompositeOperation = 'source-over';
                }
              });
              state.whiteboardState = payload.payload.drawingCommands || [];

              // Style owner tile (give host a white tile when owner)
              if (ownerId) {
                const ownerTile = document.getElementById(`tile-${ownerId}`);
                if (ownerTile) {
                  ownerTile.dataset.whiteboardOwner = 'true';
                  ownerTile.style.background = 'white';
                  ownerTile.style.color = '#111';

                  // For viewers, hide owner's video and show a preview canvas
                  const playerContainer = document.getElementById(`player-${ownerId}`);
                  if (playerContainer) playerContainer.style.display = 'none';

                  let preview = document.getElementById(`wb-preview-${ownerId}`);
                  if (!preview) {
                    preview = document.createElement('canvas');
                    preview.id = `wb-preview-${ownerId}`;
                    preview.className = 'owner-whiteboard-preview';
                    preview.style.position = 'absolute';
                    preview.style.inset = '0';
                    preview.style.width = '100%';
                    preview.style.height = '100%';
                    preview.style.zIndex = '1';
                    ownerTile.appendChild(preview);
                  }

                  const pctx = preview.getContext('2d');
                  preview.width = ownerTile.clientWidth || ownerTile.offsetWidth || 320;
                  preview.height = ownerTile.clientHeight || ownerTile.offsetHeight || 180;
                  pctx.fillStyle = '#fff';
                  pctx.fillRect(0, 0, preview.width, preview.height);

                  const sx = whiteboardCanvas.width ? (preview.width / whiteboardCanvas.width) : 1;
                  const sy = whiteboardCanvas.height ? (preview.height / whiteboardCanvas.height) : 1;
                  (state.whiteboardState || []).forEach(cmd => {
                    pctx.beginPath();
                    pctx.moveTo((cmd.fromX || 0) * sx, (cmd.fromY || 0) * sy);
                    pctx.lineTo((cmd.toX || 0) * sx, (cmd.toY || 0) * sy);
                    pctx.strokeStyle = cmd.color || '#000';
                    pctx.lineWidth = Math.max(1, (cmd.lineWidth || 2) * ((sx + sy) / 2));
                    pctx.lineCap = 'round';
                    if (cmd.tool === 'eraser') pctx.globalCompositeOperation = 'destination-out';
                    pctx.stroke();
                    if (cmd.tool === 'eraser') pctx.globalCompositeOperation = 'source-over';
                  });
                }
              }
            } else {
              state.isWhiteboardActive = false;
              state.whiteboardOwnerId = null;
              whiteboardOverlay.classList.remove('active');
              whiteboardTools.classList.remove('active');
              // Remove owner tile styling
              const tiles = document.querySelectorAll('[data-whiteboard-owner]');
              tiles.forEach(t => {
                t.style.background = '';
                t.style.color = '';
                // Remove preview canvas and restore video
                const ownerIdAttr = t.id && t.id.startsWith('tile-') ? t.id.replace('tile-', '') : null;
                const preview = ownerIdAttr ? document.getElementById(`wb-preview-${ownerIdAttr}`) : null;
                if (preview) preview.remove();
                const playerContainer = ownerIdAttr ? document.getElementById(`player-${ownerIdAttr}`) : null;
                if (playerContainer) playerContainer.style.display = '';
                delete t.dataset.whiteboardOwner;
              });
            }
          })
          .on('broadcast', { event: 'whiteboard-batch' }, (payload) => {
            if (payload.payload.userId === state.currentUser.id) return;
            if (!state.isWhiteboardActive) return;
            const commands = payload.payload.commands || [];
            commands.forEach(cmd => {
              ctx.beginPath();
              ctx.moveTo(cmd.fromX, cmd.fromY);
              ctx.lineTo(cmd.toX, cmd.toY);
              ctx.strokeStyle = cmd.color;
              ctx.lineWidth = cmd.lineWidth;
              ctx.lineCap = 'round';
              if (cmd.tool === 'eraser') {
                ctx.globalCompositeOperation = 'destination-out';
              }
              ctx.stroke();
              if (cmd.tool === 'eraser') {
                ctx.globalCompositeOperation = 'source-over';
              }
              state.whiteboardState.push(cmd);
            });
          })
          .on('broadcast', { event: 'whiteboard-clear' }, (payload) => {
            if (payload.payload.userId === state.currentUser.id) return;
            ctx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
            state.whiteboardState = [];
          })
          .on('broadcast', { event: 'mute-all' }, (payload) => {
            state.mediaControlLocked = payload.payload.locked;
            state.hardMuteLock = payload.payload.hardLock || false;
            if (state.localAudioTrack) {
              state.localAudioTrack.setEnabled(false);
              state.isMicOn = false;
              
              // Update UI
              const micBtn = document.querySelector('[data-action="mic"]');
              if (micBtn) {
                const micIcon = micBtn.querySelector('i');
                micIcon.classList.remove('fa-microphone');
                micIcon.classList.add('fa-microphone-slash');
                micBtn.classList.remove('active');
                micBtn.classList.add('media-locked');
              }
            }
            showNotification('Host muted all participants', 'mute');
          })
          .on('broadcast', { event: 'unmute-all' }, (payload) => {
            state.mediaControlLocked = payload.payload.locked;
            state.hardMuteLock = payload.payload.hardLock || false;
            const micBtn = document.querySelector('[data-action="mic"]');
            if (micBtn) {
              micBtn.classList.remove('media-locked');
            }
            showNotification('You can now unmute', 'mic');
          })
          .on('broadcast', { event: 'disable-cameras' }, (payload) => {
            state.cameraControlLocked = payload.payload.locked;
            state.hardCameraLock = payload.payload.hardLock || false;
            if (state.localVideoTrack) {
              state.localVideoTrack.setEnabled(false);
              state.isCameraOn = false;
              
              // Update UI
              const camBtn = document.querySelector('[data-action="cam"]');
              if (camBtn) {
                const camIcon = camBtn.querySelector('i');
                camIcon.classList.remove('fa-video');
                camIcon.classList.add('fa-video-slash');
                camBtn.classList.remove('active');
                camBtn.classList.add('media-locked');
              }
            }
            showNotification('Host disabled all cameras', 'camera');
          })
          .on('broadcast', { event: 'enable-cameras' }, (payload) => {
            state.cameraControlLocked = payload.payload.locked;
            state.hardCameraLock = payload.payload.hardLock || false;
            const camBtn = document.querySelector('[data-action="cam"]');
            if (camBtn) {
              camBtn.classList.remove('media-locked');
            }
            showNotification('You can now enable camera', 'camera');
          })
          .on('broadcast', { event: 'hand-raise' }, (payload) => {
            if (payload.payload.action === 'raise') {
              const { userId, userName } = payload.payload;
              state.raisedHands.set(userId, {
                name: userName,
                timestamp: Date.now(),
                userId: userId
              });
              
              // Add hand icon to correct video tile
              const userTile = document.getElementById(`tile-${userId}`);
              if (userTile) {
                const existingIcon = userTile.querySelector('.hand-icon');
                if (!existingIcon) {
                  const handIcon = document.createElement('div');
                  handIcon.className = 'hand-icon';
                  handIcon.innerHTML = '✋';
                  userTile.appendChild(handIcon);
                  userTile.classList.add('hand-raised');
                }
              }
              
              // Add message to chat for host
              if (state.isHost) {
                addMessage(`${userName} raised hand ✋`, 'system');
              }

              // Show notification to all users
              showNotification(`${userName} raised hand`, 'hand');
            }
          })
          .on('broadcast', { event: 'hand-lower' }, (payload) => {
            lowerHand(payload.payload.userId);
          })
          .on('broadcast', { event: 'screen-share-request' }, (payload) => {
            if (state.isHost) {
              state.screenShareRequests.push(payload.payload);
              showNotification(`${payload.payload.studentName} wants to share screen`, 'info');
            }
          })
          .on('broadcast', { event: 'media-request' }, (payload) => {
            if (state.isHost) {
              state.mediaRequests.push(payload.payload);
              showNotification(`${payload.payload.userName} wants to use ${payload.payload.mediaType}`, 'info');
            }
          })
          .on('broadcast', { event: 'screen-share-started' }, (payload) => {
            state.currentPresenter = payload.payload.userId;
            document.getElementById(`tile-${payload.payload.userId}`)?.classList.add('screen-sharing');
          })
          .on('broadcast', { event: 'screen-share-stopped' }, (payload) => {
            document.getElementById(`tile-${payload.payload.userId}`)?.classList.remove('screen-sharing');
            if (state.currentPresenter === payload.payload.userId) {
              state.currentPresenter = null;
            }
          })
          .on('broadcast', { event: 'screen-share-approved' }, (payload) => {
            if (!state.isHost && payload.payload.studentId === state.currentUser.id) {
              state.screenShareApproved = true;
              state.canPresent = true;
              showNotification('Your screen share has been approved! You can now share your screen.', 'check');
              
              // Enable share button if it's disabled
              const shareBtn = document.querySelector('[data-action="share"]');
              if (shareBtn) {
                shareBtn.style.pointerEvents = 'auto';
                shareBtn.style.opacity = '1';
              }
            }
          })
          .on('broadcast', { event: 'screen-share-rejected' }, (payload) => {
            if (!state.isHost && payload.payload.studentId === state.currentUser.id) {
              state.screenShareApproved = false;
              showNotification('Your screen share request was rejected', 'info');
            }
          })
          .on('broadcast', { event: 'force-stop-screenshare' }, (payload) => {
            if (state.currentPresenter === payload.payload.userId) {
              stopScreenSharing();
              showNotification('Host stopped your screen share', 'info');
            }
          })
          .on('broadcast', { event: 'student-mic-change' }, (payload) => {
            // Host can track student mic states
            if (state.isHost) {
              console.log(`Student ${payload.payload.userId} mic: ${payload.payload.isMicOn}`);
            }
          })
          .on('broadcast', { event: 'cam-change' }, (payload) => {
            const { userId, isCameraOn } = payload.payload;
            const tile = document.getElementById(`tile-${userId}`);
            if (tile) {
              const player = tile.querySelector(`#player-${userId}`);
              if (player) player.style.opacity = isCameraOn ? '1' : '0';
            }
          })
          .on('broadcast', { event: 'promote-speaker' }, (payload) => {
            if (payload.payload.userId === state.currentUser?.id) {
              enablePresenterMode(payload.payload.userId);
            }
          })
          .on('broadcast', { event: 'demote-speaker' }, (payload) => {
            if (payload.payload.userId === state.currentUser?.id) {
              disablePresenterMode(payload.payload.userId);
            }
          })
          .on('broadcast', { event: 'end-meeting-for-all' }, () => {
            if (!state.isHost) {
              showNotification('Host has ended the meeting', 'end');
              state.isIntentionalLeave = true;
              
              if (state.client) {
                state.client.leave();
                if (state.localAudioTrack) state.localAudioTrack.close();
                if (state.localVideoTrack) state.localVideoTrack.close();
              }

              setTimeout(() => {
                const gid = new URLSearchParams(window.location.search).get('groupId');
                if (gid) {
                  window.location.href = `chatroom.html?groupId=${gid}`;
                } else {
                  window.location.href = exitDestination(false);
                }
              }, 2000);
            }
          })
          .subscribe();

        loadChatHistory(gid, user.id);

        supabase.channel(`status_${user.id}`)
          .on('postgres_changes', {
            event: 'UPDATE',
            schema: 'public',
            table: 'meeting_requests',
            filter: `user_id=eq.${user.id}`
          }, (payload) => {
            if (payload.new.status === 'rejected' && payload.new.group_id === gid) {
              showNotification('You have been removed from the meeting.', 'end');
              setTimeout(() => { window.location.href = exitDestination(false); }, 2000);
            }
          })
          .subscribe();

        // Ensure canvas is properly sized when entering class
        resizeCanvas();
        window.addEventListener('resize', resizeCanvas);

        openDeviceSettingsModal(gid, user);
    }

    // ============= GUEST GATE =============
    // A visitor with a shared class link but no account used to be
    // hard-redirected to login.html instantly, with no context at all
    // about what they were even trying to join. This shows them what
    // class it is (best-effort — falls back gracefully if that read
    // isn't permitted for a signed-out visitor) and gives them a real way
    // back into this exact meeting the moment they log in or sign up,
    // instead of just dumping them on their own dashboard afterward.
    async function showGuestGate() {
      if (loadingOverlay) { loadingOverlay.classList.add('hidden'); loadingOverlay.style.display = 'none'; }

      const gid = new URLSearchParams(window.location.search).get('groupId');
      const currentUrl = window.location.href;
      const redirectParam = encodeURIComponent(currentUrl);

      let className = 'this class';
      let hostName = '';
      if (gid) {
        try {
          const { data: group } = await supabase.from('groups').select('name, created_by').eq('id', gid).maybeSingle();
          if (group?.name) className = group.name;
          if (group?.created_by) {
            const { data: hostProfile } = await supabase.from('profiles').select('full_name, username').eq('id', group.created_by).maybeSingle();
            hostName = hostProfile?.full_name || hostProfile?.username || '';
          }
        } catch (e) {
          // A signed-out visitor may not have permission to read group
          // details at all, depending on this project's RLS policies —
          // that's fine, we just fall back to a generic message below.
          console.warn('Could not load class details for guest view:', e);
        }
      }

      const gate = document.createElement('div');
      gate.id = 'guest-gate';
      gate.innerHTML = `
        <div class="guest-gate-card">
          <div class="guest-gate-logo"><img src="logo.png" alt="Peerloom" class="guest-gate-logo-img"></div>
          <h2>You've been invited to join</h2>
          <p class="guest-gate-class-name">${className}${hostName ? ` <span>· hosted by ${hostName}</span>` : ''}</p>
          <p class="guest-gate-note">Sign in or create a free account to join this live class — you'll be brought right back here afterward.</p>
          <div class="guest-gate-actions">
            <a class="guest-gate-btn primary" href="login.html?redirect=${redirectParam}"><i class="fas fa-right-to-bracket"></i> Log In</a>
            <a class="guest-gate-btn" href="signup.html?redirect=${redirectParam}"><i class="fas fa-user-plus"></i> Sign Up</a>
          </div>
        </div>
      `;
      document.body.appendChild(gate);
    }

    // ============= MEMBERSHIP GATE (live_class) =============
    // PeerLoom membership gate (spec item #6/#7): live classes require an
    // active entitlement for BOTH the lecturer host (free year or paid) and
    // a joining student (active subscription). Checked server-side too
    // (meeting_requests insert trigger), so this is defense in depth, not
    // the only line of defense — a lapsed user is stopped here before any
    // camera/mic/Agora setup ever runs.
    // NOTE: this gate's destination/copy must key off the user's ACTUAL
    // profile role (lecturer vs student), never off whether they happen to
    // be hosting this particular class. A student who is a group admin can
    // now host a live class (see isGroupAdmin below), but they are not a
    // verified lecturer — sending them to lecturer-membership.html dead-ends
    // them on a "Lecturer access only" screen they can never pass. They
    // still have (or can buy) a perfectly normal student membership, which
    // already covers live_class, so they belong on membership.html same as
    // any other student.
    function showMembershipGate({ isLecturer }) {
      if (loadingOverlay) { loadingOverlay.classList.add('hidden'); loadingOverlay.style.display = 'none'; }

      const destination = isLecturer ? 'lecturer-membership.html' : 'membership.html';
      const gate = document.createElement('div');
      gate.id = 'guest-gate';
      gate.innerHTML = `
        <div class="guest-gate-card">
          <div class="guest-gate-logo"><img src="logo.png" alt="Peerloom" class="guest-gate-logo-img"></div>
          <h2>🔒 Membership Required</h2>
          <p class="guest-gate-note">${isLecturer
            ? 'Your PeerLoom Lecturer Access is inactive. Reactivate it to start this live class.'
            : 'Your PeerLoom membership is inactive. Activate it to join this live class — GHS 7/month.'}</p>
          <div class="guest-gate-actions">
            <a class="guest-gate-btn primary" href="${destination}"><i class="fas fa-crown"></i> View Plans</a>
            <a class="guest-gate-btn" href="${exitDestination()}"><i class="fas fa-arrow-left"></i> Go Back</a>
          </div>
        </div>
      `;
      document.body.appendChild(gate);
    }

    async function initialize() {
      // Load AI API key first
      await initializeAIKey();

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        await showGuestGate();
        return;
      }

      const user = session.user;
      state.currentUser = {
        id: user.id,
        name: getUserDisplayName(user, 'User'),
        email: user.email,
        role: 'student',
        photo: user.user_metadata.avatar_url
      };
      
      const { data: myProfile } = await supabase.from('profiles').select('profile_photo, role').eq('id', user.id).single();
      if (myProfile?.profile_photo) state.currentUser.photo = myProfile.profile_photo;
      // Actual account role — used only to decide which membership page a
      // locked-out user is sent to (lecturer-membership.html vs
      // membership.html). Deliberately kept separate from "willBeHost"
      // below, which just means "will run this specific class" and now
      // includes student group admins, not just lecturers.
      const isActualLecturer = myProfile?.role === 'lecturer';

      state.isAuthenticated = true;

      const gid = new URLSearchParams(window.location.search).get('groupId');
      if (gid) {
        const { data: group } = await supabase
          .from('groups')
          .select('*')
          .eq('id', gid)
          .single();
        
        if (group) {
          state.classTitle = group.name;
          classTitleEl.textContent = group.name;
          
          state.hostId = group.created_by;

          const isAdminUser = state.currentUser.role === 'admin';

          // Live Class hosting was previously limited to the group's
          // creator (the lecturer) only. Group admins — members promoted
          // via chatroom.html's "Promote to Admin" action
          // (group_members.role = 'admin') — should be able to host too,
          // not just the original creator.
          let isGroupAdmin = false;
          if (!isAdminUser && group.created_by !== user.id) {
            const { data: membership } = await supabase
              .from('group_members')
              .select('role')
              .eq('group_id', gid)
              .eq('user_id', user.id)
              .maybeSingle();
            isGroupAdmin = membership?.role === 'admin';
          }

          const willBeHost = group.created_by === user.id || isAdminUser || isGroupAdmin;

          // PeerLoom membership gate (spec item #6/#7): checked before any
          // host tools are shown or any join flow proceeds. Admins (who
          // bypass entitlement server-side too, see peerloom_is_super_admin)
          // are never gated here.
          if (!isAdminUser && !(await canAccess('live_class'))) {
            showMembershipGate({ isLecturer: isActualLecturer });
            return;
          }

          if (willBeHost) {
            state.isHost = true;
            state.currentUser.role = 'host';
            hostTools.style.display = '';
            document.body.classList.add('is-host');
            hostNameEl.textContent = state.currentUser.name;
            state.hostName = state.currentUser.name;
          } else {
            const { data: hostProfile } = await supabase
              .from('profiles')
              .select('full_name, username')
              .eq('id', group.created_by)
              .single();

            state.hostName = hostProfile?.full_name || hostProfile?.username || 'Host';
            hostNameEl.textContent = state.hostName;
          }

          if (state.isHost) {
            // Mark session as active
            const { data: activeMarker } = await supabase
              .from('meeting_requests')
              .select('id, created_at')
              .eq('group_id', gid)
              .eq('user_id', user.id)
              .eq('status', 'host_active')
              .maybeSingle();
              
            let isStale = false;
            if (activeMarker) {
              const created = new Date(activeMarker.created_at);
              const now = new Date();
              // If session marker is older than 3 hours, treat as stale
              if ((now - created) > 3 * 60 * 60 * 1000) {
                isStale = true;
              }
            }
              
            if (!activeMarker || isStale) {
              // Clean up stale requests from previous sessions
              await supabase.from('meeting_requests').delete().eq('group_id', gid);

              await supabase.from('meeting_requests').insert({
                group_id: gid,
                user_id: user.id,
                user_name: state.currentUser.name,
                status: 'host_active'
              });
            }

            setupHostWaitingRoom(gid);
            await completeSessionSetup(gid, user);
          } else {
            // Check if host has started the meeting - with retry logic
            let hostActiveList = null;
            let retries = 0;
            const maxRetries = 3;
            
            while (retries < maxRetries && !hostActiveList) {
              const { data, error } = await supabase
                .from('meeting_requests')
                .select('id, status')
                .eq('group_id', gid)
                .eq('status', 'host_active')
                .limit(1);
              
              if (error) {
                console.error('[Initialize] Error checking host active:', error);
              } else {
                hostActiveList = data;
              }
              
              if (!hostActiveList || hostActiveList.length === 0) {
                retries++;
                console.log('[Initialize] Host check attempt', retries, '- not found yet');
                if (retries < maxRetries) {
                  // Wait 500ms before retrying
                  await new Promise(r => setTimeout(r, 500));
                }
              }
            }
            
            console.log('[Initialize] Student - host active check result:', { hostActiveList, retries });
            
            if (!hostActiveList || hostActiveList.length === 0) {
              console.log('[Initialize] Host not active - showing waiting overlay');
              showWaitingForHostOverlay(gid, user);
              return; // Do NOT proceed with class setup until host starts
            } else {
              console.log('[Initialize] Host is active - checking waiting room');
              await checkWaitingRoom(gid, user, () => completeSessionSetup(gid, user));
            }
          }
        }
      }
      
      // Only setup canvas after we're past the waiting screen
      resizeCanvas();
      window.addEventListener('resize', resizeCanvas);

      const style = document.createElement('style');
      style.textContent = `
        @keyframes slideIn {
          from { transform: translateX(100%); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
        
        @keyframes slideOut {
          from { transform: translateX(0); opacity: 1; }
          to { transform: translateX(100%); opacity: 0; }
        }
      `;
      document.head.appendChild(style);
    }

    // Make functions global for HTML event handlers
    window.handleButtonAction = handleButtonAction;
    window.toggleChatDrawer = toggleChatDrawer;
    window.toggleWhiteboard = toggleWhiteboard;
    window.takeAttendance = takeAttendance;
    window.generateSummary = generateSummary;
    window.generateQuiz = generateQuiz;
    window.suggestResources = suggestResources;
    window.muteAllParticipants = muteAllParticipants;
    window.unmuteAllParticipants = unmuteAllParticipants;
    window.disableAllCameras = disableAllCameras;
    window.enableAllCameras = enableAllCameras;
    window.toggleHostSpotlight = toggleHostSpotlight;
    window.lockAllMedia = lockAllMedia;
    window.unlockAllMedia = unlockAllMedia;
    window.showPendingRequests = showPendingRequests;
    window.closeRequestsModal = closeRequestsModal;
    window.approveScreenShare = approveScreenShare;
    window.rejectScreenShare = rejectScreenShare;
    window.copyClassLink = copyClassLink;
    window.exportAttendance = exportAttendance;
    window.closeAttendanceModal = closeAttendanceModal;
    window.cancelScreenShare = cancelScreenShare;
    window.startScreenSharing = startScreenSharing;
    // Pressed state for glass buttons (the CSS :active state is unreliable on
    // iPhones), so taps always give visible feedback.
    (function pressFeedback() {
      const sel = '.lg-btn,.ctrl-btn,.tool-btn,.share-chip,#host-tools-toggle';
      document.addEventListener('pointerdown', (e) => { const b = e.target.closest && e.target.closest(sel); if (b) b.classList.add('is-pressed'); }, { passive: true });
      ['pointerup', 'pointercancel', 'dragend'].forEach(t => document.addEventListener(t, () => {
        document.querySelectorAll('.is-pressed').forEach(n => n.classList.remove('is-pressed'));
      }, { passive: true }));
    })();
    window.closeWhiteboard = closeWhiteboard;
    window.saveWhiteboard = saveWhiteboard;
    window.openWaitingRoom = openWaitingRoom;
    window.closeWaitingRoomModal = closeWaitingRoomModal;
    window.approveStudent = approveStudent;
    window.rejectStudent = rejectStudent;
    window.approveAllStudents = approveAllStudents;
    window.resetAllRequests = resetAllRequests;
    window.removeStudent = removeStudent;
    window.clearAllHands = clearAllHands;
    window.lowerHand = lowerHand;
    window.forceStopScreenShare = forceStopScreenShare;
    window.rejoinSession = rejoinSession;
    window.submitJoinRequest = submitJoinRequest;

    window.addEventListener('beforeunload', async () => {
      if (state.client) {
        await state.client.leave();
        if (state.localAudioTrack) state.localAudioTrack.close();
        if (state.localVideoTrack) state.localVideoTrack.close();
      }
    });

    document.addEventListener('DOMContentLoaded', initialize);