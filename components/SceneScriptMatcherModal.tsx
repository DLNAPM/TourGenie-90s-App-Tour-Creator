import React, { useState, useEffect, useRef } from 'react';
import { 
  X, 
  ArrowUp, 
  ArrowDown, 
  Play, 
  Square, 
  RefreshCw, 
  Volume2, 
  VolumeX,
  Mic,
  MicOff,
  Check, 
  AlertCircle, 
  Film, 
  SlidersHorizontal, 
  ArrowRightLeft, 
  Sparkles, 
  FileText, 
  ChevronDown, 
  ChevronUp,
  Clock,
  Layers,
  Wand2,
  Scissors,
  RotateCcw,
  ImagePlus
} from 'lucide-react';
import { pcmBase64ToWavBlob, getAudioBase64Duration } from '../services/screenStudioEngine';
import { cleanNarrationText, getEffectiveSceneDuration } from '../types';

export interface SceneMatchItem {
  id: string;
  title?: string;
  previewUrl: string;
  duration: number;
  narration: string;
  audioUrl?: string;
  screenshotUrl?: string;
  rawScreenshot?: string;
  file?: File;
  videoUrl?: string;
  // Tracking if script was edited or swapped
  isAudioDirty?: boolean;
  // Choice whether to use narrator voice in this scene
  useVoiceover?: boolean;
  // Choice where narrator starts speaking per scene (seconds)
  narrationStartOffset?: number;
  // Choice where scene video ends (seconds) to trim trailing dead space
  trimEnd?: number;
  // Optional index into project screenshots array
  screenshotIndex?: number;
  // Flag set when user replaces the scene's image with an uploaded file
  isImageReplaced?: boolean;
}

interface SceneScriptMatcherModalProps {
  isOpen: boolean;
  onClose: () => void;
  scenes: SceneMatchItem[];
  onConfirmAndStitch: (matchedScenes: SceneMatchItem[]) => Promise<void>;
  onSaveToTimeline: (matchedScenes: SceneMatchItem[]) => void;
  onGenerateVoiceover?: (narrationText: string) => Promise<string>;
  isStitching?: boolean;
  renderStage?: string;
  renderProgress?: number;
}

export const SceneScriptMatcherModal: React.FC<SceneScriptMatcherModalProps> = ({
  isOpen,
  onClose,
  scenes: initialScenes,
  onConfirmAndStitch,
  onSaveToTimeline,
  onGenerateVoiceover,
  isStitching = false,
  renderStage = '',
  renderProgress = 0
}) => {
  const [items, setItems] = useState<SceneMatchItem[]>([]);
  const [playingAudioIdx, setPlayingAudioIdx] = useState<number | null>(null);
  const [generatingAudioIdx, setGeneratingAudioIdx] = useState<number | null>(null);
  const [isBulkGenerating, setIsBulkGenerating] = useState<boolean>(false);
  const [showBulkPaste, setShowBulkPaste] = useState<boolean>(false);
  const [bulkScriptText, setBulkScriptText] = useState<string>('');
  const [previewVideoIdx, setPreviewVideoIdx] = useState<number | null>(null);
  const [videoCurrentTimes, setVideoCurrentTimes] = useState<Record<number, number>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [originalMediaMap, setOriginalMediaMap] = useState<Record<string, {
    previewUrl: string;
    screenshotUrl?: string;
    rawScreenshot?: string;
    videoUrl?: string;
    file?: File;
  }>>({});

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRefs = useRef<Record<number, HTMLVideoElement | null>>({});
  const imageUploadInputRef = useRef<HTMLInputElement | null>(null);
  const replacingSceneIdxRef = useRef<number | null>(null);

  const round1 = (n: number) => Math.round(n * 10) / 10;

  // Accurate spoken duration: uses actual synthesized audio length if available, else ~2.5 words/sec
  const getSpeechDuration = (item: SceneMatchItem): number => {
    if (!item.narration || !item.narration.trim()) return 0;
    const exactAudioDur = getAudioBase64Duration(item.audioUrl);
    if (exactAudioDur && exactAudioDur > 0) {
      return round1(exactAudioDur);
    }
    const wordCount = item.narration.trim().split(/\s+/).filter(Boolean).length;
    return round1(Math.max(1, wordCount / 2.5));
  };

  const getSpeechEnd = (item: SceneMatchItem): number => {
    if (item.useVoiceover === false || !item.narration?.trim()) return 0;
    return round1((item.narrationStartOffset || 0) + getSpeechDuration(item));
  };

  const getSourceDuration = (item: SceneMatchItem): number => {
    return round1(Math.max(1, Number(item.duration) || 30));
  };

  const getEffectiveEnd = (item: SceneMatchItem): number => {
    return getEffectiveSceneDuration(getSourceDuration(item), item.trimEnd);
  };

  const formatDurationSummary = (totalSec: number): string => {
    const rounded = Math.max(0, round1(totalSec));
    const mins = Math.floor(rounded / 60);
    const secs = round1(rounded - mins * 60);
    if (mins > 0) {
      return `${mins}m ${secs.toFixed(1)}s`;
    }
    return `${secs.toFixed(1)}s`;
  };

  // Initialize or reset internal state when modal opens or initialScenes change
  useEffect(() => {
    if (isOpen && initialScenes) {
      setItems(initialScenes.map(s => {
        const srcDur = Math.max(1, Number(s.duration) || 30);
        const validTrim = s.trimEnd !== undefined && Number(s.trimEnd) > 0 && Number(s.trimEnd) < srcDur
          ? round1(Math.max(1, Number(s.trimEnd)))
          : undefined;
        return { 
          ...s, 
          narration: cleanNarrationText(s.narration),
          duration: srcDur,
          useVoiceover: s.useVoiceover !== false,
          narrationStartOffset: Math.max(0, Number(s.narrationStartOffset) || 0),
          trimEnd: validTrim,
          isAudioDirty: !s.audioUrl 
        };
      }));
      setVideoCurrentTimes({});
      setOriginalMediaMap({});
      setDragOverIdx(null);
      setPreviewVideoIdx(null);
      setErrorMessage(null);
    }
  }, [isOpen, initialScenes]);

  const toggleVoiceover = (idx: number) => {
    setItems(prev => prev.map((item, i) => i === idx ? { ...item, useVoiceover: item.useVoiceover === false ? true : false } : item));
  };

  const setAllVoiceovers = (enabled: boolean) => {
    setItems(prev => prev.map(item => ({ ...item, useVoiceover: enabled })));
  };

  const handleOffsetChange = (idx: number, offsetSec: number) => {
    setItems(prev => prev.map((item, i) => {
      if (i !== idx) return item;
      const srcDur = getSourceDuration(item);
      const maxOffset = Math.max(0, Math.min(25, round1(srcDur - 2)));
      const clamped = round1(Math.max(0, Math.min(maxOffset, Number(offsetSec) || 0)));
      // Keep trimEnd at least 1s past narrationStartOffset if trimEnd is set
      let nextTrimEnd = item.trimEnd;
      if (nextTrimEnd !== undefined && nextTrimEnd < clamped + 1) {
        nextTrimEnd = Math.min(srcDur, round1(clamped + 1));
      }
      return { ...item, narrationStartOffset: clamped, trimEnd: nextTrimEnd };
    }));
  };

  const setAllOffsets = (offsetSec: number) => {
    const clamped = round1(Math.max(0, Math.min(25, Number(offsetSec) || 0)));
    setItems(prev => prev.map(item => {
      const srcDur = getSourceDuration(item);
      const safeOffset = Math.min(clamped, Math.max(0, round1(srcDur - 2)));
      let nextTrimEnd = item.trimEnd;
      if (nextTrimEnd !== undefined && nextTrimEnd < safeOffset + 1) {
        nextTrimEnd = Math.min(srcDur, round1(safeOffset + 1));
      }
      return { ...item, narrationStartOffset: safeOffset, trimEnd: nextTrimEnd };
    }));
  };

  const handleTrimEndChange = (idx: number, newTrimEnd: number | undefined) => {
    setItems(prev => prev.map((item, i) => {
      if (i !== idx) return item;
      const srcDur = getSourceDuration(item);
      if (newTrimEnd === undefined || !Number.isFinite(newTrimEnd) || newTrimEnd >= srcDur - 0.05) {
        return { ...item, trimEnd: undefined };
      }
      const minEnd = Math.min(srcDur, Math.max(1, round1((item.narrationStartOffset || 0) + 1)));
      const clamped = round1(Math.max(minEnd, Math.min(srcDur, newTrimEnd)));
      return { ...item, trimEnd: clamped >= srcDur - 0.05 ? undefined : clamped };
    }));
  };

  const snapSceneToSpeechEnd = (idx: number, paddingSec = 0.2) => {
    const item = items[idx];
    if (!item) return;
    const srcDur = getSourceDuration(item);
    const speechEnd = getSpeechEnd(item);
    if (speechEnd <= 0) return;
    const targetEnd = round1(Math.min(srcDur, Math.max(1.5, speechEnd + paddingSec)));
    handleTrimEndChange(idx, targetEnd >= srcDur - 0.05 ? undefined : targetEnd);
  };

  const trimAllToSpeechEnd = (paddingSec = 0.2) => {
    setItems(prev => prev.map(item => {
      const srcDur = getSourceDuration(item);
      const speechEnd = getSpeechEnd(item);
      if (speechEnd <= 0) return item;
      const targetEnd = round1(Math.min(srcDur, Math.max(1.5, speechEnd + paddingSec)));
      return {
        ...item,
        trimEnd: targetEnd >= srcDur - 0.05 ? undefined : targetEnd
      };
    }));
  };

  const resetAllTrims = () => {
    setItems(prev => prev.map(item => ({ ...item, trimEnd: undefined })));
  };

  const handlePreviewTrimEnd = (idx: number) => {
    const video = videoRefs.current[idx];
    const item = items[idx];
    if (!video || !item) return;
    setPreviewVideoIdx(idx);
    const effEnd = getEffectiveEnd(item);
    const seekTo = Math.max(0, round1(effEnd - 3));
    try {
      video.currentTime = seekTo;
      video.play().catch(() => {});
    } catch {}
  };

  // --- Replace Scene Image from Device ---
  const triggerReplaceSceneImage = (idx: number) => {
    if (isStitching) return;
    replacingSceneIdxRef.current = idx;
    if (imageUploadInputRef.current) {
      imageUploadInputRef.current.value = '';
      imageUploadInputRef.current.click();
    }
  };

  const applyReplacementImageFile = (idx: number, file: File) => {
    if (!file.type.startsWith('image/')) {
      setErrorMessage('Please select a valid image file (PNG, JPG, WebP, or GIF).');
      return;
    }
    const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
    if (file.size > MAX_IMAGE_BYTES) {
      setErrorMessage('Image file is too large (max 25 MB). Please choose a smaller image.');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) {
        setErrorMessage('Could not read the selected image file.');
        return;
      }

      setErrorMessage(null);
      setItems(prev => {
        const target = prev[idx];
        if (!target) return prev;
        const key = target.id || `scene-${idx}`;
        setOriginalMediaMap(origPrev => {
          if (origPrev[key]) return origPrev;
          return {
            ...origPrev,
            [key]: {
              previewUrl: target.previewUrl,
              screenshotUrl: target.screenshotUrl,
              rawScreenshot: target.rawScreenshot,
              videoUrl: target.videoUrl,
              file: target.file
            }
          };
        });

        return prev.map((it, i) => {
          if (i !== idx) return it;
          return {
            ...it,
            previewUrl: dataUrl,
            screenshotUrl: dataUrl,
            rawScreenshot: dataUrl,
            videoUrl: undefined,
            file,
            isImageReplaced: true
          };
        });
      });

      if (previewVideoIdx === idx) {
        setPreviewVideoIdx(null);
      }
      setVideoCurrentTimes(prev => {
        if (!(idx in prev)) return prev;
        const next = { ...prev };
        delete next[idx];
        return next;
      });
    };
    reader.onerror = () => {
      setErrorMessage('Failed to read the uploaded image file. Please try again.');
    };
    reader.readAsDataURL(file);
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const targetIdx = replacingSceneIdxRef.current;
    e.target.value = '';
    if (file && targetIdx !== null && targetIdx >= 0) {
      applyReplacementImageFile(targetIdx, file);
    }
    replacingSceneIdxRef.current = null;
  };

  const handleRestoreOriginalImage = (idx: number) => {
    const target = items[idx];
    if (!target) return;
    const key = target.id || `scene-${idx}`;
    const orig = originalMediaMap[key];
    if (!orig) return;

    setItems(prev => prev.map((it, i) => {
      if (i !== idx) return it;
      return {
        ...it,
        previewUrl: orig.previewUrl,
        screenshotUrl: orig.screenshotUrl,
        rawScreenshot: orig.rawScreenshot,
        videoUrl: orig.videoUrl,
        file: orig.file,
        isImageReplaced: false
      };
    }));
  };

  const activeVoiceoverCount = items.filter(it => it.useVoiceover !== false).length;
  const trimmedScenesCount = items.filter(it => it.trimEnd !== undefined && it.trimEnd < getSourceDuration(it) - 0.05).length;
  const totalSourceDuration = items.reduce((sum, it) => sum + getSourceDuration(it), 0);
  const totalEffectiveDuration = items.reduce((sum, it) => sum + getEffectiveEnd(it), 0);
  const totalTrimmedSaved = Math.max(0, round1(totalSourceDuration - totalEffectiveDuration));

  // Clean up audio playback on unmount or close
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  if (!isOpen) return null;

  // --- Audio Playback ---
  const stopAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setPlayingAudioIdx(null);
  };

  const playVoiceover = async (idx: number) => {
    const item = items[idx];
    if (!item) return;

    if (playingAudioIdx === idx) {
      stopAudio();
      return;
    }

    stopAudio();

    try {
      let audioBase64 = item.audioUrl;
      // If no audio exists or if it's dirty, generate it if generator available
      if (!audioBase64 && item.narration.trim() && onGenerateVoiceover) {
        setGeneratingAudioIdx(idx);
        audioBase64 = await onGenerateVoiceover(item.narration);
        setItems(prev => prev.map((it, i) => i === idx ? { ...it, audioUrl: audioBase64, isAudioDirty: false } : it));
        setGeneratingAudioIdx(null);
      }

      if (!audioBase64) {
        setErrorMessage(`No voiceover audio generated for Scene ${idx + 1}. Please synthesize voiceover.`);
        return;
      }

      const blob = pcmBase64ToWavBlob(audioBase64);
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      setPlayingAudioIdx(idx);

      audio.onended = () => {
        setPlayingAudioIdx(null);
        URL.revokeObjectURL(url);
      };
      audio.onerror = () => {
        setPlayingAudioIdx(null);
        URL.revokeObjectURL(url);
      };

      await audio.play();
    } catch (err: any) {
      console.warn("Could not play audio:", err);
      setGeneratingAudioIdx(null);
      setPlayingAudioIdx(null);
      setErrorMessage(err?.message || "Failed to play voiceover audio.");
    }
  };

  // --- Voiceover Generation ---
  const generateVoiceoverForScene = async (idx: number) => {
    const item = items[idx];
    if (!item || !onGenerateVoiceover || !item.narration.trim()) return;

    setGeneratingAudioIdx(idx);
    setErrorMessage(null);
    try {
      const cleanScript = cleanNarrationText(item.narration);
      const audioBase64 = await onGenerateVoiceover(cleanScript);
      setItems(prev => prev.map((it, i) => i === idx ? { ...it, narration: cleanScript, audioUrl: audioBase64, isAudioDirty: false } : it));
    } catch (err: any) {
      setErrorMessage(`Failed to synthesize voiceover for Scene ${idx + 1}: ${err.message}`);
    } finally {
      setGeneratingAudioIdx(null);
    }
  };

  // --- Bulk Voiceover Sync ---
  const syncAllVoiceovers = async () => {
    if (!onGenerateVoiceover) return;
    setIsBulkGenerating(true);
    setErrorMessage(null);

    const updated = [...items];
    try {
      for (let i = 0; i < updated.length; i++) {
        const cleanScript = cleanNarrationText(updated[i].narration);
        if (cleanScript && (updated[i].isAudioDirty || !updated[i].audioUrl)) {
          setGeneratingAudioIdx(i);
          const audioBase64 = await onGenerateVoiceover(cleanScript);
          updated[i].narration = cleanScript;
          updated[i].audioUrl = audioBase64;
          updated[i].isAudioDirty = false;
          setItems([...updated]);
        }
      }
    } catch (err: any) {
      setErrorMessage(`Bulk audio generation interrupted: ${err.message}`);
    } finally {
      setGeneratingAudioIdx(null);
      setIsBulkGenerating(false);
    }
  };

  // --- Scene Reordering ---
  const moveScene = (index: number, direction: 'up' | 'down') => {
    stopAudio();
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= items.length) return;

    setItems(prev => {
      const next = [...prev];
      const temp = next[index];
      next[index] = next[targetIndex];
      next[targetIndex] = temp;
      return next;
    });
  };

  // --- Script Swapping between scenes ---
  const swapScripts = (idxA: number, idxB: number) => {
    if (idxA === idxB || idxA < 0 || idxB < 0 || idxA >= items.length || idxB >= items.length) return;
    stopAudio();

    setItems(prev => {
      const next = [...prev];
      const scriptA = next[idxA].narration;
      const audioA = next[idxA].audioUrl;
      const dirtyA = next[idxA].isAudioDirty;

      next[idxA] = {
        ...next[idxA],
        narration: next[idxB].narration,
        audioUrl: next[idxB].audioUrl,
        isAudioDirty: next[idxB].isAudioDirty
      };

      next[idxB] = {
        ...next[idxB],
        narration: scriptA,
        audioUrl: audioA,
        isAudioDirty: dirtyA
      };

      return next;
    });
  };

  // --- Direct Script Edit ---
  const handleScriptChange = (idx: number, newText: string) => {
    setItems(prev => prev.map((item, i) => {
      if (i === idx) {
        const isChanged = newText.trim() !== item.narration.trim();
        return {
          ...item,
          narration: newText,
          isAudioDirty: isChanged ? true : item.isAudioDirty
        };
      }
      return item;
    }));
  };

  // --- Bulk Script Distribution ---
  const handleDistributeBulkScript = () => {
    if (!bulkScriptText.trim() || items.length === 0) return;
    stopAudio();

    // Split by double newline or numbered items like "1.", "Scene 1:", etc.
    const rawLines = bulkScriptText
      .split(/\n\s*\n|\n(?=\d+[\.\)])|\n(?=Scene\s+\d+:)/i)
      .map(s => s.replace(/^\d+[\.\)]\s*/, '').replace(/^Scene\s+\d+:\s*/i, '').trim())
      .filter(Boolean);

    if (rawLines.length === 0) return;

    setItems(prev => prev.map((item, idx) => {
      if (idx < rawLines.length) {
        const newScript = rawLines[idx];
        const isChanged = newScript !== item.narration;
        return {
          ...item,
          narration: newScript,
          isAudioDirty: isChanged ? true : item.isAudioDirty
        };
      }
      return item;
    }));

    setShowBulkPaste(false);
  };

  // Helper for estimated speech duration (~2.5 words/sec) without artificial 30s floor
  const estimateDuration = (text: string) => {
    const wordCount = text.trim() ? text.trim().split(/\s+/).filter(Boolean).length : 0;
    return wordCount > 0 ? round1(Math.max(1, wordCount / 2.5)) : 0;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-700/80 rounded-3xl w-full max-w-6xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        
        {/* Header */}
        <div className="bg-slate-950/80 border-b border-slate-800 p-5 sm:p-6 flex items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <span className="p-2 bg-indigo-500/20 text-indigo-400 rounded-xl border border-indigo-500/30">
                <ArrowRightLeft className="w-5 h-5" />
              </span>
              <h2 className="text-xl sm:text-2xl font-black text-white tracking-tight flex items-center gap-2">
                Match Scenes with Scripts
                <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-indigo-900/60 text-indigo-300 border border-indigo-700/50">
                  {items.length} {items.length === 1 ? 'Scene' : 'Scenes'}
                </span>
              </h2>
            </div>
            <p className="text-xs sm:text-sm text-slate-400">
              Ensure every scene visual matches its corresponding voiceover script before stitching into the master broadcast video.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowBulkPaste(!showBulkPaste)}
              className="hidden sm:flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold border border-slate-700 transition"
              title="Paste a complete script and distribute to scenes"
            >
              <FileText className="w-4 h-4 text-indigo-400" />
              Bulk Script Tool
              {showBulkPaste ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {onGenerateVoiceover && (
              <button
                onClick={syncAllVoiceovers}
                disabled={isBulkGenerating || isStitching}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 rounded-xl text-xs font-bold transition disabled:opacity-50"
                title="Synthesize audio for any changed or swapped scripts"
              >
                <Wand2 className={`w-3.5 h-3.5 ${isBulkGenerating ? 'animate-spin' : ''}`} />
                {isBulkGenerating ? 'Syncing...' : 'Sync All Voiceovers'}
              </button>
            )}

            <button
              onClick={() => {
                stopAudio();
                onClose();
              }}
              disabled={isStitching}
              className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Bulk Script Tool Drawer */}
        {showBulkPaste && (
          <div className="bg-slate-950 border-b border-indigo-950 p-4 sm:p-6 space-y-3 animate-in slide-in-from-top duration-300">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-indigo-400" />
                <h4 className="text-xs font-bold uppercase tracking-wider text-indigo-300">
                  Paste Full Tour Script / Key Features
                </h4>
              </div>
              <span className="text-[11px] text-slate-400">
                Separate scenes with blank lines or numbers (1., 2., 3.)
              </span>
            </div>
            <textarea
              rows={4}
              value={bulkScriptText}
              onChange={(e) => setBulkScriptText(e.target.value)}
              placeholder="Paste your full script here. TourGenie will map paragraph 1 to Scene 1, paragraph 2 to Scene 2, etc..."
              className="w-full bg-slate-900 border border-slate-700 rounded-xl p-3 text-xs text-slate-200 placeholder-slate-500 focus:ring-2 focus:ring-indigo-500 outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowBulkPaste(false)}
                className="px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200"
              >
                Cancel
              </button>
              <button
                onClick={handleDistributeBulkScript}
                disabled={!bulkScriptText.trim()}
                className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-bold transition disabled:opacity-50"
              >
                Distribute to Scenes (1..{items.length})
              </button>
            </div>
          </div>
        )}

        {/* Global Voiceover, Start Delay & End-Trim Timing Bar before stitching */}
        <div className="bg-slate-900/90 border-b border-slate-800 px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2.5 text-slate-300">
            <span className="font-semibold text-slate-200 flex items-center gap-1.5 whitespace-nowrap">
              <Volume2 className="w-4 h-4 text-emerald-400" />
              {activeVoiceoverCount} of {items.length} voices active
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-slate-300 whitespace-nowrap">
              Master: <strong className="text-white">{formatDurationSummary(totalEffectiveDuration)}</strong>
            </span>
            {totalTrimmedSaved > 0 && (
              <>
                <span className="text-slate-600" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums text-rose-300 font-semibold whitespace-nowrap">
                  -{formatDurationSummary(totalTrimmedSaved)} dead space trimmed
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Global Trim End Controls */}
            <div className="flex items-center gap-1.5 border-r border-slate-700/80 pr-2.5">
              <button
                type="button"
                onClick={() => trimAllToSpeechEnd(0.2)}
                disabled={isStitching || activeVoiceoverCount === 0}
                className="px-2.5 py-1 bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/40 text-rose-200 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition whitespace-nowrap disabled:opacity-40"
                title="Automatically trim the end of every narrated scene to 0.2s after speech finishes, eliminating dead space between transitions"
              >
                <Scissors className="w-3.5 h-3.5 text-rose-400" />
                Trim All to Speech End
              </button>
              {trimmedScenesCount > 0 && (
                <button
                  type="button"
                  onClick={resetAllTrims}
                  disabled={isStitching}
                  className="px-2 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 rounded-lg text-xs font-semibold flex items-center gap-1 transition whitespace-nowrap disabled:opacity-40"
                  title="Restore all scenes to full untrimmed length"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset Trims
                </button>
              )}
            </div>

            <div className="flex items-center gap-1 border-r border-slate-700/80 pr-2">
              <span className="text-[11px] text-slate-400 mr-1 flex items-center gap-1 whitespace-nowrap">
                <Clock className="w-3 h-3 text-indigo-400" /> Start delay:
              </span>
              {[0, 1, 2, 3].map(sec => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setAllOffsets(sec)}
                  className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 rounded text-[11px] font-mono tabular-nums font-semibold transition whitespace-nowrap"
                  title={sec === 0 ? "Narrator starts immediately on all scenes" : `${sec}s start delay on all scenes`}
                >
                  {sec === 0 ? '0s' : `${sec}.0s`}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setAllVoiceovers(true)}
              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition active:scale-95 whitespace-nowrap"
              title="Enable narrator voice on all scenes"
            >
              <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
              All Voices On
            </button>
            <button
              type="button"
              onClick={() => setAllVoiceovers(false)}
              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition active:scale-95 whitespace-nowrap"
              title="Mute narrator voice on all scenes (silent background audio)"
            >
              <VolumeX className="w-3.5 h-3.5 text-amber-400" />
              Mute All
            </button>
          </div>
        </div>

        {/* Error message banner */}
        {errorMessage && (
          <div className="bg-red-500/10 border-b border-red-500/30 px-6 py-2.5 flex items-center justify-between text-xs text-red-300">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-red-400 flex-shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button onClick={() => setErrorMessage(null)} className="text-red-400 hover:text-white text-xs font-bold">
              Dismiss
            </button>
          </div>
        )}

        {/* Stitching Progress Banner */}
        {isStitching && (
          <div className="bg-indigo-950/80 border-b border-indigo-700/50 p-4 px-6 space-y-2">
            <div className="flex items-center justify-between text-xs font-bold text-indigo-200">
              <span className="flex items-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin text-indigo-400" />
                {renderStage || 'Stitching scenes and synchronized voiceovers into Master MP4...'}
              </span>
              <span>{renderProgress}%</span>
            </div>
            <div className="w-full bg-slate-800 rounded-full h-2 overflow-hidden">
              <div 
                className="bg-indigo-500 h-full transition-all duration-300 ease-out"
                style={{ width: `${Math.max(5, renderProgress)}%` }}
              />
            </div>
          </div>
        )}

        {/* Hidden file input for per-scene image replacement */}
        <input
          ref={imageUploadInputRef}
          type="file"
          accept="image/*"
          onChange={handleImageInputChange}
          className="hidden"
          aria-hidden="true"
        />

        {/* Scene List Body */}
        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
          <div className="bg-slate-800/40 border border-slate-800 rounded-2xl p-3.5 flex items-center justify-between text-xs text-slate-300">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-400 shrink-0" />
              <span>
                <strong>Tip:</strong> Reorder scenes with <strong>↑ / ↓</strong>, click <strong>Replace Image</strong> (or drag & drop an image onto any scene preview) to swap its visual from your device, or use <strong>Swap with</strong> to match narration scripts.
              </span>
            </div>
          </div>

          {items.map((item, idx) => {
            const isVideo = item.previewUrl && !item.previewUrl.startsWith('data:image') && !item.previewUrl.endsWith('.png') && !item.previewUrl.endsWith('.jpg') && !item.previewUrl.endsWith('.jpeg') && !item.previewUrl.endsWith('.webp');
            const hasAudio = !!item.audioUrl;
            const isPlaying = playingAudioIdx === idx;
            const isGeneratingThisAudio = generatingAudioIdx === idx;
            const sourceDur = getSourceDuration(item);
            const effectiveEnd = getEffectiveEnd(item);
            const isTrimmed = effectiveEnd < sourceDur - 0.05;
            const trimmedOutSec = Math.max(0, round1(sourceDur - effectiveEnd));
            const speechDur = getSpeechDuration(item);
            const speechEnd = getSpeechEnd(item);
            const startOffset = item.narrationStartOffset || 0;
            const minTrimEnd = Math.min(sourceDur, Math.max(1, round1(startOffset + 1)));
            const trailingDeadSpace = speechEnd > 0 ? Math.max(0, round1(effectiveEnd - speechEnd)) : 0;
            const currentPlayhead = videoCurrentTimes[idx] ?? 0;

            return (
              <div 
                key={item.id || `scene-item-${idx}`}
                className={`bg-slate-800/80 border rounded-2xl p-4 sm:p-5 transition-all ${
                  item.isAudioDirty 
                    ? 'border-amber-500/40 shadow-sm shadow-amber-500/5' 
                    : 'border-slate-700/80 hover:border-slate-600'
                }`}
              >
                <div className="flex flex-col lg:flex-row gap-5">
                  
                  {/* Left Column: Scene Visual, Order & Video Cut Preview Controls */}
                  <div className="w-full lg:w-72 flex-shrink-0 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
                        <Film className="w-3.5 h-3.5" />
                        Scene {idx + 1} of {items.length}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => moveScene(idx, 'up')}
                          disabled={idx === 0 || isStitching}
                          className="p-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-30 transition"
                          title="Move scene earlier in timeline"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => moveScene(idx, 'down')}
                          disabled={idx === items.length - 1 || isStitching}
                          className="p-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-30 transition"
                          title="Move scene later in timeline"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Visual Media Container (also supports drag-and-drop image replacement) */}
                    <div
                      onDragOver={(e) => {
                        if (isStitching) return;
                        e.preventDefault();
                        if (dragOverIdx !== idx) setDragOverIdx(idx);
                      }}
                      onDragLeave={() => {
                        if (dragOverIdx === idx) setDragOverIdx(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverIdx(null);
                        if (isStitching) return;
                        const droppedFile = e.dataTransfer.files?.[0];
                        if (droppedFile) {
                          applyReplacementImageFile(idx, droppedFile);
                        }
                      }}
                      className={`relative aspect-video rounded-xl overflow-hidden bg-slate-950 border shadow-inner group transition-all ${
                        dragOverIdx === idx
                          ? 'border-indigo-400 ring-2 ring-indigo-500/60'
                          : item.isImageReplaced
                            ? 'border-emerald-500/60'
                            : 'border-slate-700/60'
                      }`}
                    >
                      {isVideo ? (
                        <video 
                          ref={(el) => { videoRefs.current[idx] = el; }}
                          src={item.previewUrl} 
                          className="w-full h-full object-contain" 
                          controls={previewVideoIdx === idx}
                          playsInline
                          onLoadedMetadata={(e) => {
                            const vidDur = e.currentTarget.duration;
                            if (Number.isFinite(vidDur) && vidDur > 1) {
                              const roundedDur = round1(vidDur);
                              setItems(prev => prev.map((it, i) => {
                                if (i !== idx) return it;
                                if (Math.abs((it.duration || 30) - roundedDur) < 0.2) return it;
                                const clampedTrim = it.trimEnd !== undefined
                                  ? (it.trimEnd < roundedDur - 0.05 ? Math.max(1, it.trimEnd) : undefined)
                                  : undefined;
                                return { ...it, duration: roundedDur, trimEnd: clampedTrim };
                              }));
                            }
                          }}
                          onTimeUpdate={(e) => {
                            const t = round1(e.currentTarget.currentTime);
                            setVideoCurrentTimes(prev => prev[idx] === t ? prev : { ...prev, [idx]: t });
                            if (!e.currentTarget.paused && e.currentTarget.currentTime >= effectiveEnd) {
                              e.currentTarget.pause();
                              e.currentTarget.currentTime = effectiveEnd;
                            }
                          }}
                        />
                      ) : item.previewUrl ? (
                        <img 
                          src={item.previewUrl} 
                          alt={item.title || `Scene ${idx + 1}`} 
                          className="w-full h-full object-contain" 
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center text-slate-500 gap-1.5 text-xs">
                          <ImagePlus className="w-6 h-6" />
                          <span>No image selected</span>
                        </div>
                      )}
                      
                      <div className="absolute top-2 left-2 bg-black/75 backdrop-blur-sm px-2 py-0.5 rounded text-[11px] font-mono tabular-nums font-bold text-white flex items-center gap-1.5">
                        <Clock className="w-3 h-3 text-indigo-400" />
                        <span>{effectiveEnd.toFixed(1)}s</span>
                        {isTrimmed && (
                          <span className="text-rose-300 font-semibold">/ {sourceDur.toFixed(1)}s</span>
                        )}
                      </div>

                      {item.isImageReplaced && (
                        <div className="absolute top-2 right-2 bg-emerald-600/90 backdrop-blur-sm px-2 py-0.5 rounded text-[10px] font-bold text-white flex items-center gap-1 shadow">
                          <Check className="w-3 h-3" />
                          <span>Replaced</span>
                        </div>
                      )}

                      {dragOverIdx === idx && (
                        <div className="absolute inset-0 bg-indigo-950/80 backdrop-blur-xs flex flex-col items-center justify-center text-indigo-200 text-xs font-bold gap-1.5 pointer-events-none">
                          <ImagePlus className="w-6 h-6 text-indigo-400" />
                          <span>Drop image to replace Scene {idx + 1}</span>
                        </div>
                      )}

                      {isVideo && previewVideoIdx !== idx && (
                        <button
                          onClick={() => setPreviewVideoIdx(idx)}
                          className="absolute inset-0 m-auto w-10 h-10 rounded-full bg-black/60 text-white flex items-center justify-center opacity-70 group-hover:opacity-100 transition shadow-lg"
                          title="Preview video"
                        >
                          <Play className="w-4 h-4 fill-white ml-0.5" />
                        </button>
                      )}
                    </div>

                    {/* Replace Scene Image Action Row */}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => triggerReplaceSceneImage(idx)}
                        disabled={isStitching}
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-[11px] font-semibold text-indigo-200 flex items-center justify-center gap-1.5 transition whitespace-nowrap disabled:opacity-40"
                        title="Upload an image from your device to replace this scene's visual"
                      >
                        <ImagePlus className="w-3.5 h-3.5 text-indigo-400" />
                        <span>{item.isImageReplaced ? 'Change Image' : 'Replace Image'}</span>
                      </button>
                      {item.isImageReplaced && originalMediaMap[item.id || `scene-${idx}`] && (
                        <button
                          type="button"
                          onClick={() => handleRestoreOriginalImage(idx)}
                          disabled={isStitching}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-[11px] font-semibold text-slate-300 flex items-center justify-center gap-1 transition whitespace-nowrap disabled:opacity-40"
                          title="Restore original scene visual"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Restore</span>
                        </button>
                      )}
                    </div>

                    {/* Video End-Trim Preview Actions */}
                    {isVideo && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handlePreviewTrimEnd(idx)}
                          disabled={isStitching}
                          className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700/80 border border-slate-700 text-[11px] font-semibold text-slate-200 flex items-center justify-center gap-1.5 transition whitespace-nowrap disabled:opacity-40"
                          title="Play the final 3 seconds leading up to your trim cut point"
                        >
                          <Play className="w-3 h-3 text-indigo-400" />
                          Preview Cut
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const vid = videoRefs.current[idx];
                            const t = vid ? round1(vid.currentTime) : currentPlayhead;
                            if (t >= minTrimEnd) {
                              handleTrimEndChange(idx, t);
                            }
                          }}
                          disabled={isStitching || currentPlayhead < minTrimEnd}
                          className="flex-1 px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-[11px] font-semibold text-rose-200 flex items-center justify-center gap-1.5 transition whitespace-nowrap disabled:opacity-40"
                          title={currentPlayhead < minTrimEnd ? `Play or scrub video past ${minTrimEnd.toFixed(1)}s to set cut here` : `Trim video end at current playhead (${currentPlayhead.toFixed(1)}s)`}
                        >
                          <Scissors className="w-3 h-3 text-rose-400" />
                          <span className="font-mono tabular-nums">
                            {currentPlayhead >= minTrimEnd ? `Cut ${currentPlayhead.toFixed(1)}s` : 'Cut Here'}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Right Column: Script Matching & Voiceover */}
                  <div className="flex-1 space-y-3">
                    
                    {/* Header: Script assignment selector, Per-Scene Voiceover Choice & Swap tool */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-700/60">
                      <div className="flex items-center gap-2.5">
                        <label className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
                          <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-400" />
                          Matched Script:
                        </label>

                        {/* Per-Scene Voiceover Selector */}
                        <button
                          type="button"
                          onClick={() => toggleVoiceover(idx)}
                          disabled={isStitching}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition border ${
                            item.useVoiceover !== false
                              ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/30'
                              : 'bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
                          }`}
                          title={item.useVoiceover !== false ? "Narrator voice is ACTIVE for this scene. Click to mute." : "Narrator voice is MUTED for this scene. Click to enable."}
                        >
                          {item.useVoiceover !== false ? (
                            <>
                              <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                              <span>Narrator Voice: ON</span>
                            </>
                          ) : (
                            <>
                              <VolumeX className="w-3.5 h-3.5 text-amber-400" />
                              <span>Narrator Voice: MUTED</span>
                            </>
                          )}
                        </button>
                      </div>

                      {/* Swap script dropdown */}
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-slate-400">Swap with:</span>
                        <select
                          className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200 outline-none hover:border-indigo-500 transition"
                          value=""
                          onChange={(e) => {
                            const targetIdx = parseInt(e.target.value, 10);
                            if (!isNaN(targetIdx)) {
                              swapScripts(idx, targetIdx);
                            }
                          }}
                        >
                          <option value="" disabled>Select scene to swap with...</option>
                          {items.map((other, otherIdx) => {
                            if (otherIdx === idx) return null;
                            const snippet = other.narration ? `"${other.narration.substring(0, 30)}..."` : `(Empty)`;
                            return (
                              <option key={otherIdx} value={otherIdx}>
                                Scene {otherIdx + 1}: {snippet}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    </div>

                    {/* Script Textarea */}
                    <div className="space-y-1">
                      <textarea
                        rows={3}
                        value={item.narration}
                        onChange={(e) => handleScriptChange(idx, e.target.value)}
                        placeholder={`Enter voiceover script for Scene ${idx + 1}...`}
                        className={`w-full bg-slate-900/90 border rounded-xl p-3 text-xs sm:text-sm text-slate-100 placeholder-slate-500 focus:ring-2 focus:ring-indigo-500 outline-none leading-relaxed resize-y font-normal ${
                          item.useVoiceover === false ? 'border-slate-700/60 opacity-80' : 'border-slate-700 focus:border-indigo-500'
                        }`}
                      />
                      <div className="flex items-center justify-between text-[11px] text-slate-400 px-1">
                        <span className="font-mono tabular-nums">
                          {item.narration.trim().split(/\s+/).filter(Boolean).length} words · {hasAudio ? `${speechDur.toFixed(1)}s actual audio` : `~${speechDur.toFixed(1)}s est. speech`}
                        </span>
                        {item.useVoiceover === false ? (
                          <span className="text-amber-400 font-semibold flex items-center gap-1">
                            <VolumeX className="w-3 h-3 text-amber-400" /> Narrator voice MUTED (silent in stitched master)
                          </span>
                        ) : item.isAudioDirty ? (
                          <span className="text-amber-400 font-semibold flex items-center gap-1">
                            <AlertCircle className="w-3 h-3" /> Voiceover audio needs re-sync
                          </span>
                        ) : hasAudio ? (
                          <span className="text-emerald-400 font-semibold flex items-center gap-1">
                            <Check className="w-3 h-3" /> Voiceover synced
                          </span>
                        ) : (
                          <span className="text-slate-400">No voiceover audio synthesized</span>
                        )}
                      </div>
                    </div>

                    {/* Unified Scene Timing & End-Trim Controller */}
                    <div className="bg-slate-950/60 border border-slate-700/60 rounded-xl p-3.5 space-y-3">
                      
                      {/* Row 1: Narrator Start Offset */}
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs">
                            <Clock className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                            <span className="font-semibold text-slate-200">Narrator Starts</span>
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums font-semibold text-indigo-300">
                              {startOffset === 0 ? '0.0s (Immediate)' : `+${startOffset.toFixed(1)}s`}
                            </span>
                          </div>

                          <div className="flex items-center gap-1">
                            {[0, 1, 2, 3, 5].filter(s => s <= Math.max(0, sourceDur - 2)).map((presetSec) => (
                              <button
                                key={presetSec}
                                type="button"
                                onClick={() => handleOffsetChange(idx, presetSec)}
                                disabled={isStitching}
                                className={`px-2 py-0.5 rounded text-[11px] font-mono tabular-nums font-semibold transition border whitespace-nowrap ${
                                  startOffset === presetSec
                                    ? 'bg-indigo-600 text-white border-indigo-500'
                                    : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500 hover:bg-slate-800'
                                }`}
                              >
                                {presetSec === 0 ? '0s' : `${presetSec}s`}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex items-center gap-3">
                          <span className="text-[11px] text-slate-400 font-mono tabular-nums w-8 text-right">0.0s</span>
                          <input
                            type="range"
                            min="0"
                            max={Math.max(0, Math.min(25, round1(sourceDur - 2)))}
                            step="0.5"
                            value={startOffset}
                            onChange={(e) => handleOffsetChange(idx, parseFloat(e.target.value))}
                            disabled={isStitching}
                            aria-label={`Scene ${idx + 1} narrator start delay`}
                            className="flex-1 accent-indigo-500 h-2 bg-slate-900 rounded-lg cursor-pointer border border-slate-700/80"
                          />
                          <div className="flex items-center gap-1 pl-1 border-l border-slate-800">
                            <input
                              type="number"
                              min="0"
                              max={Math.max(0, Math.min(25, round1(sourceDur - 2)))}
                              step="0.5"
                              value={startOffset}
                              onChange={(e) => handleOffsetChange(idx, parseFloat(e.target.value) || 0)}
                              disabled={isStitching}
                              aria-label={`Scene ${idx + 1} narrator start delay seconds`}
                              className="w-14 px-1.5 py-0.5 bg-slate-900 border border-slate-700 rounded text-center text-xs font-mono tabular-nums font-bold text-indigo-300 outline-none focus:border-indigo-500"
                            />
                            <span className="text-[10px] text-slate-400 font-semibold">s</span>
                          </div>
                        </div>
                      </div>

                      {/* Row 2: Trim Video End (Eliminate Dead Space) */}
                      <div className="pt-2.5 border-t border-slate-800/80 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <Scissors className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                            <span className="font-semibold text-slate-200">Trim Scene End</span>
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums font-semibold text-white">
                              {effectiveEnd.toFixed(1)}s <span className="text-slate-400 font-normal">/ {sourceDur.toFixed(1)}s</span>
                            </span>
                            {isTrimmed ? (
                              <span className="font-mono tabular-nums text-[11px] font-semibold text-rose-300">
                                (-{trimmedOutSec.toFixed(1)}s cut)
                              </span>
                            ) : trailingDeadSpace > 1.0 ? (
                              <span className="font-mono tabular-nums text-[11px] font-semibold text-amber-300">
                                ({trailingDeadSpace.toFixed(1)}s dead space)
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1">
                            {speechEnd > 0 && speechEnd < sourceDur - 0.3 && (
                              <button
                                type="button"
                                onClick={() => snapSceneToSpeechEnd(idx, 0.2)}
                                disabled={isStitching}
                                className={`px-2 py-0.5 rounded text-[11px] font-semibold transition border flex items-center gap-1 whitespace-nowrap ${
                                  trailingDeadSpace > 0.5
                                    ? 'bg-rose-600 hover:bg-rose-500 text-white border-rose-500'
                                    : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500 hover:bg-slate-800'
                                }`}
                                title={`Trim scene end to ${Math.min(sourceDur, round1(speechEnd + 0.2)).toFixed(1)}s (0.2s after narrator finishes)`}
                              >
                                <Scissors className="w-3 h-3" />
                                Snap to Speech End
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleTrimEndChange(idx, round1(effectiveEnd - 1))}
                              disabled={isStitching || effectiveEnd <= minTrimEnd}
                              className="px-2 py-0.5 rounded text-[11px] font-mono tabular-nums font-semibold bg-slate-900 text-slate-300 border border-slate-700 hover:border-slate-500 hover:bg-slate-800 transition disabled:opacity-35 whitespace-nowrap"
                              title="Trim 1 second off the end"
                            >
                              -1s
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTrimEndChange(idx, round1(effectiveEnd - 3))}
                              disabled={isStitching || effectiveEnd <= minTrimEnd}
                              className="px-2 py-0.5 rounded text-[11px] font-mono tabular-nums font-semibold bg-slate-900 text-slate-300 border border-slate-700 hover:border-slate-500 hover:bg-slate-800 transition disabled:opacity-35 whitespace-nowrap"
                              title="Trim 3 seconds off the end"
                            >
                              -3s
                            </button>
                            {isTrimmed && (
                              <button
                                type="button"
                                onClick={() => handleTrimEndChange(idx, undefined)}
                                disabled={isStitching}
                                className="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700 transition whitespace-nowrap"
                                title="Reset to full untrimmed duration"
                              >
                                Full
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-3">
                          <span className="text-[11px] text-slate-400 font-mono tabular-nums w-8 text-right">
                            {minTrimEnd.toFixed(1)}s
                          </span>
                          <input
                            type="range"
                            min={minTrimEnd}
                            max={sourceDur}
                            step="0.1"
                            value={effectiveEnd}
                            onChange={(e) => handleTrimEndChange(idx, parseFloat(e.target.value))}
                            disabled={isStitching}
                            aria-label={`Scene ${idx + 1} trim end timestamp`}
                            className="flex-1 accent-rose-500 h-2 bg-slate-900 rounded-lg cursor-pointer border border-slate-700/80"
                          />
                          <div className="flex items-center gap-1 pl-1 border-l border-slate-800">
                            <input
                              type="number"
                              min={minTrimEnd}
                              max={sourceDur}
                              step="0.1"
                              value={effectiveEnd}
                              onChange={(e) => {
                                const val = parseFloat(e.target.value);
                                if (!isNaN(val)) handleTrimEndChange(idx, val);
                              }}
                              disabled={isStitching}
                              aria-label={`Scene ${idx + 1} trim end seconds`}
                              className="w-14 px-1.5 py-0.5 bg-slate-900 border border-rose-500/40 rounded text-center text-xs font-mono tabular-nums font-bold text-rose-300 outline-none focus:border-rose-400"
                            />
                            <span className="text-[10px] text-slate-400 font-semibold">s</span>
                          </div>
                        </div>
                      </div>

                      {/* Interactive Unified Visual Timeline Bar (click anywhere to set cut point) */}
                      <div className="space-y-1 pt-0.5">
                        <div
                          role="slider"
                          aria-label={`Scene ${idx + 1} interactive trim timeline`}
                          aria-valuemin={minTrimEnd}
                          aria-valuemax={sourceDur}
                          aria-valuenow={effectiveEnd}
                          tabIndex={0}
                          onClick={(e) => {
                            if (isStitching) return;
                            const rect = e.currentTarget.getBoundingClientRect();
                            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                            const clickedSec = round1(ratio * sourceDur);
                            if (clickedSec >= minTrimEnd) {
                              handleTrimEndChange(idx, clickedSec);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (isStitching) return;
                            if (e.key === 'ArrowLeft') {
                              e.preventDefault();
                              handleTrimEndChange(idx, round1(effectiveEnd - 0.5));
                            } else if (e.key === 'ArrowRight') {
                              e.preventDefault();
                              handleTrimEndChange(idx, round1(effectiveEnd + 0.5));
                            }
                          }}
                          className="relative w-full h-6 rounded-md bg-slate-900 border border-slate-800 flex overflow-hidden text-[10px] font-semibold cursor-crosshair select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                          title="Click anywhere along the bar to set the exact end-trim cut point"
                        >
                          {/* 1. Pre-speech intro delay */}
                          {startOffset > 0 && (
                            <div 
                              style={{ width: `${Math.min(100, (startOffset / sourceDur) * 100)}%` }}
                              className="bg-amber-500/20 border-r border-amber-500/40 text-amber-300 flex items-center justify-center truncate px-1 font-mono tabular-nums"
                              title={`Intro delay: ${startOffset.toFixed(1)}s`}
                            >
                              {startOffset >= 2 ? `Delay ${startOffset.toFixed(1)}s` : ''}
                            </div>
                          )}

                          {/* 2. Active spoken narration window (clipped at effectiveEnd) */}
                          {speechEnd > startOffset && (
                            <div 
                              style={{ 
                                width: `${Math.max(0, ((Math.min(effectiveEnd, speechEnd) - startOffset) / sourceDur) * 100)}%` 
                              }}
                              className={`${item.useVoiceover !== false ? 'bg-emerald-500/30 text-emerald-200 border-r border-emerald-500/40' : 'bg-slate-700/40 text-slate-400 border-r border-slate-600'} flex items-center justify-center truncate px-1 font-mono tabular-nums`}
                              title={`Spoken narration: ${speechDur.toFixed(1)}s (ends at ${speechEnd.toFixed(1)}s)`}
                            >
                              {item.useVoiceover !== false ? `Speech (${speechDur.toFixed(1)}s)` : 'Muted'}
                            </div>
                          )}

                          {/* 3. Remaining outro / dead space before cut point */}
                          {effectiveEnd > Math.max(startOffset, speechEnd) && (
                            <div
                              style={{
                                width: `${Math.max(0, ((effectiveEnd - Math.max(startOffset, speechEnd)) / sourceDur) * 100)}%`
                              }}
                              className={`${trailingDeadSpace > 1.5 ? 'bg-amber-950/40 text-amber-300/90' : 'bg-slate-900 text-slate-400'} flex items-center justify-center truncate px-1 font-mono tabular-nums`}
                              title={trailingDeadSpace > 0 ? `Trailing outro / dead space: ${trailingDeadSpace.toFixed(1)}s` : 'Active visual'}
                            >
                              {trailingDeadSpace > 1.5 ? `Dead space ${trailingDeadSpace.toFixed(1)}s` : (effectiveEnd - Math.max(startOffset, speechEnd) >= 2 ? 'Outro' : '')}
                            </div>
                          )}

                          {/* 4. Trimmed-out dead space region */}
                          {isTrimmed && (
                            <div
                              style={{ width: `${Math.max(0, ((sourceDur - effectiveEnd) / sourceDur) * 100)}%` }}
                              className="bg-rose-950/60 border-l-2 border-rose-400 text-rose-300 flex items-center justify-center truncate px-1 font-mono tabular-nums"
                              title={`Trimmed out: ${effectiveEnd.toFixed(1)}s to ${sourceDur.toFixed(1)}s (-${trimmedOutSec.toFixed(1)}s removed)`}
                            >
                              {trimmedOutSec >= 2 ? `Trimmed -${trimmedOutSec.toFixed(1)}s` : ''}
                            </div>
                          )}

                          {/* Live Video Playhead Indicator */}
                          {isVideo && currentPlayhead > 0 && currentPlayhead <= sourceDur && (
                            <div
                              style={{ left: `${Math.min(100, (currentPlayhead / sourceDur) * 100)}%` }}
                              className="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_6px_rgba(255,255,255,0.9)] pointer-events-none"
                            />
                          )}
                        </div>

                        <div className="flex flex-wrap justify-between gap-2 text-[10px] text-slate-400 font-mono tabular-nums px-0.5">
                          <span>0.0s Start</span>
                          {speechEnd > 0 && (
                            <span className="text-emerald-300/90">
                              Speech ends: {speechEnd.toFixed(1)}s
                            </span>
                          )}
                          <span className={isTrimmed ? 'text-rose-300 font-semibold' : 'text-slate-400'}>
                            {isTrimmed
                              ? `Cut at ${effectiveEnd.toFixed(1)}s (full ${sourceDur.toFixed(1)}s)`
                              : `Full length ${sourceDur.toFixed(1)}s`}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Audio Preview & Synthesis Buttons */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => playVoiceover(idx)}
                          disabled={!item.narration.trim() || isGeneratingThisAudio}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition ${
                            isPlaying
                              ? 'bg-amber-600 hover:bg-amber-500 text-white'
                              : 'bg-slate-700 hover:bg-slate-600 text-slate-200'
                          } disabled:opacity-40`}
                        >
                          {isPlaying ? (
                            <>
                              <Square className="w-3.5 h-3.5 fill-white" /> Stop
                            </>
                          ) : (
                            <>
                              <Volume2 className="w-3.5 h-3.5 text-indigo-400" /> Play Voiceover
                            </>
                          )}
                        </button>

                        {onGenerateVoiceover && (
                          <button
                            type="button"
                            onClick={() => generateVoiceoverForScene(idx)}
                            disabled={!item.narration.trim() || isGeneratingThisAudio}
                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                              item.isAudioDirty
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30'
                                : 'bg-slate-700/60 text-slate-300 hover:bg-slate-700'
                            } disabled:opacity-40`}
                            title="Synthesize fresh Gemini voiceover for this script"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingThisAudio ? 'animate-spin' : ''}`} />
                            {isGeneratingThisAudio ? 'Synthesizing...' : (item.isAudioDirty ? 'Re-synthesize Audio' : 'Synthesize Voiceover')}
                          </button>
                        )}
                      </div>

                      {/* Quick assignment button from existing scene scripts */}
                      <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                        <span>Assign script from:</span>
                        <select
                          className="bg-slate-900 border border-slate-700 rounded px-2 py-0.5 text-xs text-slate-300 outline-none"
                          value=""
                          onChange={(e) => {
                            const sourceIdx = parseInt(e.target.value, 10);
                            if (!isNaN(sourceIdx) && items[sourceIdx]) {
                              const chosen = items[sourceIdx];
                              handleScriptChange(idx, chosen.narration);
                              // Copy audio if available
                              if (chosen.audioUrl) {
                                setItems(prev => prev.map((it, i) => i === idx ? { ...it, narration: chosen.narration, audioUrl: chosen.audioUrl, isAudioDirty: false } : it));
                              }
                            }
                          }}
                        >
                          <option value="" disabled>Choose...</option>
                          {items.map((it, sIdx) => (
                            <option key={sIdx} value={sIdx}>
                              Scene {sIdx + 1} Script
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="bg-slate-950 border-t border-slate-800 p-4 sm:p-6 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="text-xs text-slate-400 space-y-0.5">
            <p className="font-semibold text-slate-300 flex items-center gap-1.5">
              <Check className="w-4 h-4 text-emerald-400" />
              Exact Sequence, Voiceover & End-Trim Applied
            </p>
            <p className="font-mono tabular-nums">
              {items.length} scenes · {formatDurationSummary(totalEffectiveDuration)} master length
              {totalTrimmedSaved > 0 ? ` (${formatDurationSummary(totalTrimmedSaved)} dead space removed)` : ''} · {activeVoiceoverCount}/{items.length} voices active
            </p>
          </div>

          <div className="flex items-center gap-3 w-full sm:w-auto">
            <button
              onClick={() => {
                stopAudio();
                onSaveToTimeline(items);
                onClose();
              }}
              disabled={isStitching}
              className="flex-1 sm:flex-initial px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-bold transition border border-slate-700 disabled:opacity-50"
            >
              Save Order to Timeline
            </button>

            <button
              onClick={async () => {
                stopAudio();
                await onConfirmAndStitch(items);
              }}
              disabled={isStitching || items.length === 0}
              className="flex-1 sm:flex-initial px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg shadow-indigo-600/30 transition active:scale-95 disabled:opacity-50"
            >
              <Sparkles className="w-4 h-4" />
              {isStitching ? 'Stitching Master Video...' : `Confirm & Stitch Master Video (${items.length} Scenes)`}
            </button>
          </div>
        </div>

      </div>
    </div>
  );
};
