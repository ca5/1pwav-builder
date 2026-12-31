import React, { useState, useEffect, useRef } from 'react';
import readmeText from '../README.md?raw';
import licenseText from '../LICENSE?raw';


// TypeScript Interface Declarations
interface AUv3Plugin {
  slot: number;
  name: string;
  componentType: string;
  componentSubType: string;
  componentManufacturer: string;
  bypass: boolean;
  stateB64: string;
}

interface StemTrack {
  id: string;
  name: string;
  filename: string;
  blob: Blob;
  buffer: AudioBuffer | null;
  color: string;
  volume: number;
  muted: boolean;
  soloed: boolean;
  plugins: AUv3Plugin[];
  gainNode: GainNode;
  waveformOverview?: number[];
}

interface SyncClock {
  filename: string | null;
  blob: Blob | null;
  buffer: AudioBuffer | null;
  peaks: number[];
  tempoMap: TempoMapEntry[];
}

interface TempoMapEntry {
  samplePosition: number;
  bpm: number;
  timeSignature: [number, number];
  bar: number;
  beat: number;
  isDownbeat: boolean;
}

// Helper: Create multi-channel 32-bit Float WAV Blob
export const createMultiChannelWavBlob = (channelBuffers: Float32Array[], sampleRate: number) => {
  const numChannels = channelBuffers.length;
  const numSamples = channelBuffers[0].length;
  const dataSize = numSamples * numChannels * 4;
  const headerSize = 46; // fmt size = 18, wFormatTag = 3 (float)
  const buffer = new ArrayBuffer(headerSize);
  const view = new DataView(buffer);
  
  const writeString = (v: DataView, offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      v.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  
  writeString(view, 0, 'RIFF');
  view.setUint32(4, headerSize - 8 + dataSize, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 18, true); // Chunk size
  view.setUint16(20, 3, true); // IEEE Float
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 4, true); // Byte rate
  view.setUint16(32, numChannels * 4, true); // Block align
  view.setUint16(34, 32, true); // Bits per sample
  view.setUint16(36, 0, true); // cbSize
  
  writeString(view, 38, 'data');
  view.setUint32(42, dataSize, true);
  
  // Interleave
  const dataBuffer = new Float32Array(numSamples * numChannels);
  for (let i = 0; i < numSamples; i++) {
    for (let c = 0; c < numChannels; c++) {
      dataBuffer[i * numChannels + c] = channelBuffers[c][i];
    }
  }
  
  return new Blob([buffer, dataBuffer], { type: 'audio/wav' });
};

// Helper: High quality offline resampling for AudioBuffer
export const resampleAudioBuffer = async (sourceBuffer: AudioBuffer, targetSampleRate: number): Promise<AudioBuffer> => {
  if (sourceBuffer.sampleRate === targetSampleRate) return sourceBuffer;
  const numChannels = sourceBuffer.numberOfChannels;
  const targetLength = Math.max(1, Math.round(sourceBuffer.duration * targetSampleRate));
  const OfflineAudioCtxClass = window.OfflineAudioContext || (window as any).webkitOfflineAudioContext;
  const offlineCtx = new OfflineAudioCtxClass(numChannels, targetLength, targetSampleRate);
  const bufferSource = offlineCtx.createBufferSource();
  bufferSource.buffer = sourceBuffer;
  bufferSource.connect(offlineCtx.destination);
  bufferSource.start(0);
  return await offlineCtx.startRendering();
};

// Helper: Calculate downsampled waveform overview data (min/max peak values)
export const calculateOverviewData = (buffer: AudioBuffer): number[] => {
  const downsampleRatio = 1024;
  const waveformOverview: number[] = [];
  const numChannels = buffer.numberOfChannels;
  const length = buffer.length;
  const channelData: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channelData.push(buffer.getChannelData(c));
  }
  for (let i = 0; i < length; i += downsampleRatio) {
    const chunkEnd = Math.min(i + downsampleRatio, length);
    for (let c = 0; c < numChannels; c++) {
      const data = channelData[c];
      let min = 0;
      let max = 0;
      for (let j = i; j < chunkEnd; j++) {
        const val = data[j];
        if (val < min) min = val;
        if (val > max) max = val;
      }
      waveformOverview.push(Math.round(min * 1000) / 1000);
      waveformOverview.push(Math.round(max * 1000) / 1000);
    }
  }
  return waveformOverview;
};

// Helper: Create 1PWAV RIFF/WAVE header buffer with optional 512-byte sector alignment (JUNK chunk)
export const create1pwavHeader = (options: {
  sampleRate: number;
  totalChannels: number;
  totalSamples: number;
  bitDepth: number; // 16, 24, 32
  manifest: any;
  alignSector512?: boolean;
}): { headerBuffer: ArrayBuffer; dataOffset: number } => {
  const { sampleRate, totalChannels, totalSamples, bitDepth, manifest, alignSector512 = false } = options;
  const isFloat = bitDepth === 32;
  const bytesPerSample = bitDepth === 24 ? 3 : (bitDepth === 16 ? 2 : 4);
  const wFormatTag = isFloat ? 3 : 1;
  const fmtChunkSize = isFloat ? 18 : 16;

  const jsonStr = JSON.stringify(manifest, null, 2);
  const jsonBytes = new TextEncoder().encode(jsonStr);
  const jsonPadding = jsonBytes.length % 2 !== 0 ? 1 : 0;

  const dataSize = totalSamples * totalChannels * bytesPerSample;

  // Header components before optional JUNK and data chunk:
  // RIFF(12) + fmt(8 + fmtChunkSize) + 1pwv(8 + jsonBytes.length + jsonPadding)
  const offsetBefore = 12 + 8 + fmtChunkSize + 8 + jsonBytes.length + jsonPadding;

  let junkSize = 0;
  let useJunk = false;

  if (alignSector512) {
    useJunk = true;
    // Data sample bytes start after JUNK chunk (8 + junkSize) and data header (8):
    // dataOffset = offsetBefore + 8 + junkSize + 8 = offsetBefore + 16 + junkSize
    const unpaddedDataStart = offsetBefore + 16;
    const targetDataStart = Math.ceil(unpaddedDataStart / 512) * 512;
    junkSize = targetDataStart - unpaddedDataStart;
  }

  const junkChunkTotal = useJunk ? 8 + junkSize : 0;
  const headerSize = offsetBefore + junkChunkTotal + 8;
  const riffSize = headerSize - 8 + dataSize;

  const headerBuffer = new ArrayBuffer(headerSize);
  const headerView = new DataView(headerBuffer);

  const writeString = (v: DataView, offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      v.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // 1. RIFF
  writeString(headerView, 0, 'RIFF');
  headerView.setUint32(4, riffSize, true);
  writeString(headerView, 8, 'WAVE');

  // 2. fmt
  let cur = 12;
  writeString(headerView, cur, 'fmt ');
  headerView.setUint32(cur + 4, fmtChunkSize, true);
  headerView.setUint16(cur + 8, wFormatTag, true);
  headerView.setUint16(cur + 10, totalChannels, true);
  headerView.setUint32(cur + 12, sampleRate, true);
  headerView.setUint32(cur + 16, sampleRate * totalChannels * bytesPerSample, true);
  headerView.setUint16(cur + 20, totalChannels * bytesPerSample, true);
  headerView.setUint16(cur + 22, bitDepth, true);
  if (isFloat) {
    headerView.setUint16(cur + 24, 0, true);
  }
  cur += 8 + fmtChunkSize;

  // 3. 1pwv
  writeString(headerView, cur, '1pwv');
  headerView.setUint32(cur + 4, jsonBytes.length, true);
  const u8Header = new Uint8Array(headerBuffer);
  u8Header.set(jsonBytes, cur + 8);
  cur += 8 + jsonBytes.length;
  if (jsonPadding > 0) {
    headerView.setUint8(cur, 0);
    cur += 1;
  }

  // 4. JUNK (if enabled)
  if (useJunk) {
    writeString(headerView, cur, 'JUNK');
    headerView.setUint32(cur + 4, junkSize, true);
    // ArrayBuffer is zero-initialized by default, so junk payload is already all 0x00
    cur += 8 + junkSize;
  }

  // 5. data Header
  writeString(headerView, cur, 'data');
  headerView.setUint32(cur + 4, dataSize, true);
  cur += 8;

  return {
    headerBuffer,
    dataOffset: cur
  };
};

// Helper: Parse 1PWAV metadata and data chunk info
export const parse1pwavFile = async (file: File) => {
  // Read first 12 bytes for RIFF/WAVE header
  const headerBuffer = await file.slice(0, 12).arrayBuffer();
  const headerView = new DataView(headerBuffer);
  
  const readStringFromBuffer = (bufView: DataView, offset: number, length: number) => {
    let str = '';
    for (let i = 0; i < length; i++) {
      str += String.fromCharCode(bufView.getUint8(offset + i));
    }
    return str;
  };
  
  if (readStringFromBuffer(headerView, 0, 4) !== 'RIFF' || readStringFromBuffer(headerView, 8, 4) !== 'WAVE') {
    throw new Error('有効な RIFF WAVE ファイルではありません。');
  }
  
  let offset = 12;
  let formatInfo = null;
  let metadata = null;
  let dataOffset = -1;
  let dataSize = -1;
  
  while (offset < file.size) {
    // Read only the 8-byte chunk header (ID and Size)
    const chunkHeaderBuffer = await file.slice(offset, offset + 8).arrayBuffer();
    if (chunkHeaderBuffer.byteLength < 8) {
      break;
    }
    const chunkHeaderView = new DataView(chunkHeaderBuffer);
    const chunkId = readStringFromBuffer(chunkHeaderView, 0, 4);
    const chunkSize = chunkHeaderView.getUint32(4, true);
    
    if (chunkId === 'fmt ') {
      // Read fmt content
      const fmtBuffer = await file.slice(offset + 8, offset + 8 + chunkSize).arrayBuffer();
      const fmtView = new DataView(fmtBuffer);
      const audioFormat = fmtView.getUint16(0, true);
      const channels = fmtView.getUint16(2, true);
      const sampleRate = fmtView.getUint32(4, true);
      const bitsPerSample = fmtView.getUint16(14, true);
      formatInfo = { audioFormat, channels, sampleRate, bitsPerSample };
    } else if (chunkId === '1pwv') {
      // Read 1pwv metadata chunk content
      const metaBlob = file.slice(offset + 8, offset + 8 + chunkSize);
      const metaText = await metaBlob.text();
      metadata = JSON.parse(metaText);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = chunkSize;
      // data chunk is the large audio stream, we don't need to scan past it
      break;
    }
    
    offset += 8 + chunkSize;
    if (chunkSize % 2 !== 0) {
      offset += 1;
    }
  }
  
  if (!formatInfo) {
    throw new Error('WAV フォーマット情報が見つかりません。');
  }
  if (!metadata) {
    throw new Error('1PWAV メタデータ (1pwvチャンク) が見つかりません。');
  }
  if (dataOffset === -1) {
    throw new Error('WAV オーディオデータ (dataチャンク) が見つかりません。');
  }
  
  return { format: formatInfo, metadata, dataOffset, dataSize };
};

// Helper: Deinterleave 1pwav audio data in chunks to save memory
export const deinterleave1pwav = async (
  file: File, 
  chunkInfo: any, 
  onProgress: (progress: number) => void
) => {
  const { format, metadata, dataOffset, dataSize } = chunkInfo;
  const totalChannels = format.channels;
  const depthVal = format.bitsPerSample || 32;
  const bytesPerSample = depthVal === 24 ? 3 : (depthVal === 16 ? 2 : 4);
  const totalSamples = metadata.totalSamples || Math.floor(dataSize / (totalChannels * bytesPerSample));
  
  const trackBuffers: Float32Array[][] = metadata.tracks.map((track: any) => {
    const trackChs = track.channels;
    const channelsData = [];
    for (let c = 0; c < trackChs; c++) {
      channelsData.push(new Float32Array(totalSamples));
    }
    return channelsData;
  });
  
  const blockSize = 65536; // frames
  const bytesPerFrame = totalChannels * bytesPerSample;
  
  for (let offset = 0; offset < totalSamples; offset += blockSize) {
    const currentBlockSize = Math.min(blockSize, totalSamples - offset);
    const startByte = dataOffset + offset * bytesPerFrame;
    const endByte = startByte + currentBlockSize * bytesPerFrame;
    
    const blockBlob = file.slice(startByte, endByte);
    const blockBuffer = await blockBlob.arrayBuffer();
    const blockView = new DataView(blockBuffer);
    
    // Deinterleave block
    for (let i = 0; i < currentBlockSize; i++) {
      for (let tIdx = 0; tIdx < metadata.tracks.length; tIdx++) {
        const track = metadata.tracks[tIdx];
        const numTrackChannels = track.channels;
        const startCh = track.channelIndexStart;
        
        for (let c = 0; c < numTrackChannels; c++) {
          const sampleIdx = (i * totalChannels + startCh + c) * bytesPerSample;
          if (sampleIdx + bytesPerSample <= blockBuffer.byteLength) {
            let sample = 0;
            if (depthVal === 16) {
              const val = blockView.getInt16(sampleIdx, true);
              sample = val / 32767;
            } else if (depthVal === 24) {
              const b0 = blockView.getUint8(sampleIdx);
              const b1 = blockView.getUint8(sampleIdx + 1);
              const b2 = blockView.getUint8(sampleIdx + 2);
              let val = b0 | (b1 << 8) | (b2 << 16);
              if (val & 0x800000) {
                val |= ~0xFFFFFF; // Sign extend
              }
              sample = val / 8388607;
            } else { // 32-bit Float
              sample = blockView.getFloat32(sampleIdx, true);
            }
            trackBuffers[tIdx][c][offset + i] = sample;
          }
        }
      }
    }
    
    onProgress(offset / totalSamples);
  }
  
  return trackBuffers;
};

// Helper: Synthesize audio buffer and blob for sync clock based on tempoMap metadata
export const synthesizeSyncClockBuffer = (
  tempoMap: any[],
  totalSamples: number,
  sampleRate: number
) => {
  const clockData = new Float32Array(totalSamples);
  const burstDuration = 0.03; // 30ms pulse
  const burstSamples = Math.floor(sampleRate * burstDuration);
  
  for (const beat of tempoMap) {
    const onsetPos = beat.samplePosition;
    const amp = beat.isDownbeat ? 0.9 : 0.45;
    const freq = beat.isDownbeat ? 1000.0 : 800.0;
    
    for (let s = 0; s < burstSamples; s++) {
      if (onsetPos + s < totalSamples) {
        const env = 1.0 - (s / burstSamples);
        clockData[onsetPos + s] = Math.sin(2 * Math.PI * freq * (s / sampleRate)) * amp * env;
      }
    }
  }
  return clockData;
};

// Helper function to decode WAV files directly without AudioContext.decodeAudioData
// to bypass browser's device clock resampling and prevent clock drift.
export const decodeWavDirectly = (arrayBuffer: ArrayBuffer, audioCtx: AudioContext): Promise<AudioBuffer> => {
  return new Promise((resolve, reject) => {
    try {
      const view = new DataView(arrayBuffer);
      
      const readStringFromBuffer = (bufView: DataView, offset: number, length: number) => {
        let str = '';
        for (let i = 0; i < length; i++) {
          str += String.fromCharCode(bufView.getUint8(offset + i));
        }
        return str;
      };

      if (readStringFromBuffer(view, 0, 4) !== 'RIFF' || readStringFromBuffer(view, 8, 4) !== 'WAVE') {
        throw new Error("有効な RIFF WAVE ファイルではありません。");
      }
      
      let offset = 12;
      let channels = 0;
      let sampleRate = 0;
      let bitsPerSample = 0;
      let audioFormat = 0;
      let dataOffset = 0;
      let dataSize = 0;
      
      while (offset < arrayBuffer.byteLength) {
        if (offset + 8 > arrayBuffer.byteLength) break;
        const chunkId = readStringFromBuffer(view, offset, 4);
        const chunkSize = view.getUint32(offset + 4, true);
        
        if (chunkId === 'fmt ') {
          audioFormat = view.getUint16(offset + 8, true);
          channels = view.getUint16(offset + 10, true);
          sampleRate = view.getUint32(offset + 12, true);
          bitsPerSample = view.getUint16(offset + 22, true);
        } else if (chunkId === 'data') {
          dataOffset = offset + 8;
          dataSize = chunkSize;
        }
        
        offset += 8 + chunkSize;
        if (chunkSize % 2 !== 0) {
          offset += 1;
        }
      }
      
      if (channels === 0 || sampleRate === 0) {
        throw new Error("WAV フォーマット情報が見つかりません。");
      }
      if (dataOffset === 0) {
        throw new Error("WAV オーディオデータ (dataチャンク) が見つかりません。");
      }
      
      if (audioFormat !== 1 && audioFormat !== 3) {
        throw new Error("サポートされていない WAV フォーマットです（PCM または IEEE Float のみ対応）。");
      }
      
      const bytesPerSample = bitsPerSample / 8;
      const numSamples = Math.floor(dataSize / (channels * bytesPerSample));
      const audioBuffer = audioCtx.createBuffer(channels, numSamples, sampleRate);
      
      for (let c = 0; c < channels; c++) {
        const channelData = audioBuffer.getChannelData(c);
        
        if (audioFormat === 1) { // PCM
          if (bitsPerSample === 16) {
            for (let i = 0; i < numSamples; i++) {
              const sampleIdx = dataOffset + (i * channels + c) * 2;
              if (sampleIdx + 2 <= arrayBuffer.byteLength) {
                const val = view.getInt16(sampleIdx, true);
                channelData[i] = val / 32767.0;
              }
            }
          } else if (bitsPerSample === 24) {
            for (let i = 0; i < numSamples; i++) {
              const sampleIdx = dataOffset + (i * channels + c) * 3;
              if (sampleIdx + 3 <= arrayBuffer.byteLength) {
                const b0 = view.getUint8(sampleIdx);
                const b1 = view.getUint8(sampleIdx + 1);
                const b2 = view.getUint8(sampleIdx + 2);
                let val = b0 | (b1 << 8) | (b2 << 16);
                if (val & 0x800000) {
                  val |= ~0xFFFFFF; // Sign extend
                }
                channelData[i] = val / 8388607.0;
              }
            }
          } else if (bitsPerSample === 32) {
            for (let i = 0; i < numSamples; i++) {
              const sampleIdx = dataOffset + (i * channels + c) * 4;
              if (sampleIdx + 4 <= arrayBuffer.byteLength) {
                const val = view.getInt32(sampleIdx, true);
                channelData[i] = val / 2147483647.0;
              }
            }
          } else if (bitsPerSample === 8) {
            for (let i = 0; i < numSamples; i++) {
              const sampleIdx = dataOffset + (i * channels + c);
              if (sampleIdx < arrayBuffer.byteLength) {
                const val = view.getUint8(sampleIdx);
                channelData[i] = (val - 128) / 127.0;
              }
            }
          } else {
            throw new Error(`サポートされていないビット深度です: ${bitsPerSample}`);
          }
        } else if (audioFormat === 3) { // IEEE Float
          if (bitsPerSample === 32) {
            for (let i = 0; i < numSamples; i++) {
              const sampleIdx = dataOffset + (i * channels + c) * 4;
              if (sampleIdx + 4 <= arrayBuffer.byteLength) {
                channelData[i] = view.getFloat32(sampleIdx, true);
              }
            }
          } else {
            throw new Error(`サポートされていない Float ビット深度です: ${bitsPerSample}`);
          }
        }
      }
      
      resolve(audioBuffer);
    } catch (err) {
      reject(err);
    }
  });
};

export default function App() {
  // Global States
  const [projectName, setProjectName] = useState('LiveSet_01');
  const [version] = useState('2.0.0');
  const [fixedBpm, setFixedBpm] = useState(120.0);
  const [fixedBeats, setFixedBeats] = useState(4);
  const [bitDepth, setBitDepth] = useState('24');
  const [exportProfile, setExportProfile] = useState<'standard' | 'teensy'>('standard');
  const [alignSector512, setAlignSector512] = useState(false);
  const [includeOverview, setIncludeOverview] = useState(true);
  const [toast, setToast] = useState({ message: '', visible: false });

  // Sync Clock State
  const [syncClock, setSyncClock] = useState<SyncClock>({
    filename: null,
    blob: null,
    buffer: null,
    peaks: [],
    tempoMap: []
  });

  // Track (Stems) list
  const [tracks, setTracks] = useState<StemTrack[]>([]);



  const repoUrl = import.meta.env.VITE_REPO_URL || 'https://github.com/ca5/1pwav-builder';
  const [docModal, setDocModal] = useState<'readme' | 'license' | null>(null);

  const [generatorModal, setGeneratorModal] = useState<{
    isOpen: boolean;
    bpm: number;
    beats: number;
    sampleRate: number;
  } | null>(null);

  // Playback Control States (React state for quick UI toggle play/stop button)
  const [isPlaying, setIsPlaying] = useState(false);
  const [playOffset, setPlayOffset] = useState(0);

  // Refs for Web Audio API & animation loop (to run fast UI update at 60fps without react re-render)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const playStartTimeRef = useRef<number>(0);
  const playOffsetRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(false);
  const tracksRef = useRef<StemTrack[]>([]);
  const syncClockRef = useRef<SyncClock>({
    filename: null,
    blob: null,
    buffer: null,
    peaks: [],
    tempoMap: []
  });
  const fixedBpmRef = useRef<number>(120.0);
  const fixedBeatsRef = useRef<number>(4);
  const animationFrameIdRef = useRef<number | null>(null);

  // DOM direct reference for performance updates during playback
  const timeCurrentElRef = useRef<HTMLSpanElement>(null);
  const timeTotalElRef = useRef<HTMLSpanElement>(null);
  const currentBpmElRef = useRef<HTMLSpanElement>(null);
  const currentBarElRef = useRef<HTMLSpanElement>(null);
  const currentBeatElRef = useRef<HTMLSpanElement>(null);
  const globalSeekElRef = useRef<HTMLInputElement>(null);
  const playheadElRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Drag and Drop Sort State
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);

  // Sync state variables with refs for accessibility inside Web Audio callbacks & RAF
  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  useEffect(() => {
    syncClockRef.current = syncClock;
  }, [syncClock]);

  useEffect(() => {
    fixedBpmRef.current = fixedBpm;
  }, [fixedBpm]);

  useEffect(() => {
    fixedBeatsRef.current = fixedBeats;
  }, [fixedBeats]);

  useEffect(() => {
    playOffsetRef.current = playOffset;
  }, [playOffset]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  // Toast Auto-hide
  useEffect(() => {
    if (toast.visible) {
      const t = setTimeout(() => setToast(prev => ({ ...prev, visible: false })), 3000);
      return () => clearTimeout(t);
    }
  }, [toast.visible]);

  const showToast = (message: string) => {
    setToast({ message, visible: true });
  };

  // Initialize Audio Context
  const initAudio = () => {
    if (!audioCtxRef.current) {
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      audioCtxRef.current = new AudioContextClass();
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume();
    }
  };

  // Peak detection thresholds
  const [threshold, setThreshold] = useState(0.20);
  const [minBpm, setMinBpm] = useState(60);

  // Peak and Tempo analysis when clock loads or parameters change
  useEffect(() => {
    if (syncClock.buffer) {
      analyzeSyncClock(syncClock.buffer);
    }
  }, [threshold, minBpm]);

  const analyzeSyncClock = (buffer: AudioBuffer) => {
    const sampleRate = buffer.sampleRate;
    const channelData = buffer.getChannelData(0);
    const maxBpm = 240;
    const minSamplesBetweenBeats = Math.floor(sampleRate * (60 / maxBpm));
    
    const peaks: { samplePosition: number; amplitude: number }[] = [];
    let i = 0;
    
    while (i < channelData.length) {
      const val = Math.abs(channelData[i]);
      if (val >= threshold) {
        const windowSize = Math.floor(sampleRate * 0.02); // 20ms local window
        let localMaxVal = 0;
        let localMaxIdx = i;
        for (let j = 0; j < windowSize && (i + j) < channelData.length; j++) {
          const localVal = Math.abs(channelData[i + j]);
          if (localVal > localMaxVal) {
            localMaxVal = localVal;
            localMaxIdx = i + j;
          }
        }
        peaks.push({
          samplePosition: localMaxIdx,
          amplitude: localMaxVal
        });
        i = localMaxIdx + minSamplesBetweenBeats;
      } else {
        i++;
      }
    }

    // Filter duplicate peaks
    const filteredPeaks: typeof peaks = [];
    for (const p of peaks) {
      if (filteredPeaks.length === 0) {
        filteredPeaks.push(p);
      } else {
        const lastP = filteredPeaks[filteredPeaks.length - 1];
        if (p.samplePosition - lastP.samplePosition >= minSamplesBetweenBeats) {
          filteredPeaks.push(p);
        }
      }
    }

    const peaksWithInfo = filteredPeaks.map((p, idx) => {
      const isDownbeat = p.amplitude > 0.75 || idx === 0;
      return {
        ...p,
        isDownbeat,
        idx
      };
    });

    const tempoMap: TempoMapEntry[] = [];
    let barCounter = 1;

    const downbeatIndices: number[] = [];
    for (let k = 0; k < peaksWithInfo.length; k++) {
      if (peaksWithInfo[k].isDownbeat) {
        downbeatIndices.push(k);
      }
    }
    downbeatIndices.push(peaksWithInfo.length);

    // First compute raw BPM for each peak
    const rawBpms: number[] = [];
    for (let k = 0; k < peaksWithInfo.length; k++) {
      const pos = peaksWithInfo[k].samplePosition;
      let localBpm = 120.0;
      if (k < filteredPeaks.length - 1) {
        const nextPos = filteredPeaks[k + 1].samplePosition;
        const deltaSamples = nextPos - pos;
        localBpm = (60 * sampleRate) / deltaSamples;
      } else if (rawBpms.length > 0) {
        localBpm = rawBpms[rawBpms.length - 1];
      }
      rawBpms.push(localBpm);
    }

    // Apply moving average smoothing (window size = 9 beats) to eliminate peak detection jitter
    const smoothedBpms: number[] = [];
    const windowSize = 9;
    const half = Math.floor(windowSize / 2);
    for (let i = 0; i < rawBpms.length; i++) {
      let sum = 0;
      let count = 0;
      for (let j = -half; j <= half; j++) {
        const idx = i + j;
        if (idx >= 0 && idx < rawBpms.length) {
          sum += rawBpms[idx];
          count++;
        }
      }
      smoothedBpms.push(sum / count);
    }

    for (let d = 0; d < downbeatIndices.length - 1; d++) {
      const startIdx = downbeatIndices[d];
      const endIdx = downbeatIndices[d + 1];
      const numBeatsInBar = endIdx - startIdx;
      
      for (let k = startIdx; k < endIdx; k++) {
        const pos = peaksWithInfo[k].samplePosition;
        const localBpm = smoothedBpms[k];

        tempoMap.push({
          samplePosition: pos,
          bpm: localBpm,
          timeSignature: [numBeatsInBar, 4],
          bar: barCounter,
          beat: k - startIdx + 1,
          isDownbeat: k === startIdx
        });
      }
      barCounter++;
    }

    setSyncClock(prev => ({
      ...prev,
      peaks: filteredPeaks.map(p => p.samplePosition),
      tempoMap
    }));
  };

  // Generate fixed BPM tempo map
  const generateFixedBpmTempoMap = () => {
    if (syncClockRef.current.buffer) return;

    if (tracksRef.current.length === 0) {
      setSyncClock(prev => ({ ...prev, tempoMap: [] }));
      return;
    }

    const sampleRate = tracksRef.current[0].buffer ? tracksRef.current[0].buffer.sampleRate : 44100;
    const totalSamples = tracksRef.current[0].buffer ? tracksRef.current[0].buffer.length : 0;

    const bpmVal = fixedBpmRef.current;
    const beatsVal = fixedBeatsRef.current;
    const beatDuration = 60.0 / bpmVal;
    const beatSamplesExact = sampleRate * beatDuration;

    const tempoMap: TempoMapEntry[] = [];
    let currentSampleExact = 0.0;
    let barCounter = 1;
    let beatCounter = 1;

    while (Math.round(currentSampleExact) < totalSamples) {
      const isDownbeat = (beatCounter === 1);
      tempoMap.push({
        samplePosition: Math.round(currentSampleExact),
        bpm: bpmVal,
        timeSignature: [beatsVal, 4],
        bar: barCounter,
        beat: beatCounter,
        isDownbeat
      });
      currentSampleExact += beatSamplesExact;
      beatCounter++;
      if (beatCounter > beatsVal) {
        barCounter++;
        beatCounter = 1;
      }
    }

    setSyncClock(prev => ({ ...prev, tempoMap }));
  };

  // Trigger fixed BPM recalculation when track length changes
  useEffect(() => {
    if (!syncClock.buffer) {
      if (syncClock.tempoMap.length === 0) {
        generateFixedBpmTempoMap();
      }
    }
  }, [tracks.length]);

  // Recalculate fixed BPM tempo map when user manually updates settings
  useEffect(() => {
    if (!syncClock.buffer) {
      generateFixedBpmTempoMap();
    }
  }, [fixedBpm, fixedBeats]);

  // Load sync clock wave buffer
  const loadSyncClock = (file: File) => {
    initAudio();
    showToast('同期クロックをデコード・解析中...');
    
    const reader = new FileReader();
    reader.onload = async (e) => {
      const arrayBuffer = e.target?.result as ArrayBuffer;
      try {
        const decodedBuffer = await decodeWavDirectly(arrayBuffer, audioCtxRef.current!);

        setSyncClock({
          filename: file.name,
          blob: file,
          buffer: decodedBuffer,
          peaks: [],
          tempoMap: []
        });

        // Set parameters
        analyzeSyncClock(decodedBuffer);
        showToast('同期クロック波形をデコード・解析しました。');
      } catch (err) {
        console.error(err);
        showToast('WAVファイルのデコードに失敗しました。');
      }
    };
    reader.readAsArrayBuffer(file);
  };

  // Remove sync clock
  const removeClock = () => {
    if (isPlaying) {
      stopPlayback();
    }

    setSyncClock({
      filename: null,
      blob: null,
      buffer: null,
      peaks: [],
      tempoMap: []
    });

    showToast('同期クロックを削除しました。');
    
    // Defer update so state is updated
    setTimeout(() => {
      generateFixedBpmTempoMap();
      updateUIPlayback(playOffsetRef.current);
    }, 0);
  };

  // Add Stem Track
  const addStemTrack = (file: File) => {
    initAudio();
    const cleanName = file.name.replace(/\.[^/.]+$/, "");
    const trackId = 'track_' + Math.random().toString(36).substring(2, 11);
    
    const colors = ['#00e5ff', '#ff007f', '#9d4edd', '#00e676', '#ffb300', '#2196f3'];
    const presetColor = colors[tracks.length % colors.length];

    const gainNode = audioCtxRef.current!.createGain();
    gainNode.gain.value = 0.8;
    gainNode.connect(audioCtxRef.current!.destination);

    const newTrack: StemTrack = {
      id: trackId,
      name: cleanName,
      filename: file.name,
      blob: file,
      buffer: null,
      color: presetColor,
      volume: 0.8,
      muted: false,
      soloed: false,
      plugins: [],
      gainNode
    };

    setTracks(prev => [...prev, newTrack]);

    const reader = new FileReader();
    reader.onload = async (e) => {
      const arrayBuffer = e.target?.result as ArrayBuffer;
      try {
        const decodedBuffer = await decodeWavDirectly(arrayBuffer, audioCtxRef.current!);

        if (syncClockRef.current.buffer) {
          const clockLen = syncClockRef.current.buffer.length;
          if (Math.abs(decodedBuffer.length - clockLen) > 10) {
            showToast(`警告: STEM「${file.name}」のサンプル長が同期クロックと一致しません。`);
          }
        } else if (tracksRef.current.length > 1) {
          const firstLen = tracksRef.current[0].buffer?.length || 0;
          if (firstLen > 0 && Math.abs(decodedBuffer.length - firstLen) > 10) {
            showToast(`警告: STEM「${file.name}」のサンプル長が他のトラックと一致しません。`);
          }
        }

        const overview = calculateOverviewData(decodedBuffer);
        setTracks(prev =>
          prev.map(t => (t.id === trackId ? { ...t, buffer: decodedBuffer, waveformOverview: overview } : t))
        );
        showToast(`STEM「${file.name}」のデコードが完了しました。`);
      } catch (err) {
        console.error(err);
        showToast(`STEM「${file.name}」のデコードに失敗しました。`);
        setTracks(prev => prev.filter(t => t.id !== trackId));
      }
    };
    reader.readAsArrayBuffer(file);
  };

  // Remove Track
  const removeTrack = (trackId: string) => {
    if (isPlaying) {
      stopPlayback();
    }
    const track = tracks.find(t => t.id === trackId);
    if (track?.gainNode) {
      track.gainNode.disconnect();
    }
    setTracks(prev => prev.filter(t => t.id !== trackId));
    showToast('トラックを削除しました。');
  };

  // Update Volumes / Mute / Solo logic in nodes
  const updateGains = () => {
    const hasSolo = tracksRef.current.some(t => t.soloed);
    tracksRef.current.forEach(track => {
      let targetVolume = track.volume;
      if (track.muted) {
        targetVolume = 0;
      } else if (hasSolo && !track.soloed) {
        targetVolume = 0;
      }
      track.gainNode.gain.setValueAtTime(targetVolume, audioCtxRef.current?.currentTime || 0);
    });
  };

  useEffect(() => {
    updateGains();
  }, [tracks]);

  // Track control handlers
  const handleVolumeChange = (trackId: string, value: number) => {
    setTracks(prev =>
      prev.map(t => (t.id === trackId ? { ...t, volume: value } : t))
    );
  };

  const handleMuteToggle = (trackId: string) => {
    setTracks(prev =>
      prev.map(t => (t.id === trackId ? { ...t, muted: !t.muted } : t))
    );
  };

  const handleSoloToggle = (trackId: string) => {
    setTracks(prev => {
      const track = prev.find(t => t.id === trackId);
      if (!track) return prev;
      const willSolo = !track.soloed;
      return prev.map(t => (t.id === trackId ? { ...t, soloed: willSolo } : t));
    });
  };

  // Playback engine
  const startPlayback = () => {
    initAudio();
    if (isPlayingRef.current) return;

    let maxDuration = 0;
    tracks.forEach(track => {
      if (track.buffer) maxDuration = Math.max(maxDuration, track.buffer.duration);
    });
    if (syncClock.buffer) {
      maxDuration = Math.max(maxDuration, syncClock.buffer.duration);
    }

    if (maxDuration === 0) {
      showToast('再生可能なトラックがありません。');
      return;
    }

    let offset = playOffsetRef.current;
    if (offset >= maxDuration) {
      offset = 0;
      playOffsetRef.current = 0;
      setPlayOffset(0);
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
    playStartTimeRef.current = audioCtxRef.current!.currentTime;

    const sources: AudioBufferSourceNode[] = [];
    tracks.forEach(track => {
      if (!track.buffer) return;
      const src = audioCtxRef.current!.createBufferSource();
      src.buffer = track.buffer;
      src.connect(track.gainNode);
      src.start(playStartTimeRef.current, offset);
      sources.push(src);
    });

    activeSourcesRef.current = sources;
    updateGains();
    
    // Start RAF loop
    animationFrameIdRef.current = requestAnimationFrame(animatePlayhead);
  };

  const pausePlayback = () => {
    if (!isPlayingRef.current) return;
    isPlayingRef.current = false;
    setIsPlaying(false);

    if (animationFrameIdRef.current) {
      cancelAnimationFrame(animationFrameIdRef.current);
    }

    activeSourcesRef.current.forEach(src => {
      try {
        src.stop();
      } catch (e) {
        // Source might have finished
      }
      src.disconnect();
    });
    activeSourcesRef.current = [];

    const elapsed = audioCtxRef.current!.currentTime - playStartTimeRef.current;
    const endPos = playOffsetRef.current + elapsed;
    playOffsetRef.current = endPos;
    setPlayOffset(endPos);
  };

  const stopPlayback = () => {
    pausePlayback();
    playOffsetRef.current = 0;
    setPlayOffset(0);
    setTimeout(() => updateUIPlayback(0), 0);
  };

  const animatePlayhead = () => {
    if (!isPlayingRef.current) return;
    const elapsed = audioCtxRef.current!.currentTime - playStartTimeRef.current;
    const currentPos = playOffsetRef.current + elapsed;
    
    updateUIPlayback(currentPos);
    animationFrameIdRef.current = requestAnimationFrame(animatePlayhead);
  };

  const updateUIPlayback = (seconds: number) => {
    let maxDuration = 0;
    tracksRef.current.forEach(t => {
      if (t.buffer) maxDuration = Math.max(maxDuration, t.buffer.duration);
    });
    if (syncClockRef.current.buffer) {
      maxDuration = Math.max(maxDuration, syncClockRef.current.buffer.duration);
    }

    if (maxDuration === 0) return;

    if (seconds >= maxDuration) {
      stopPlayback();
      return;
    }

    // Direct DOM writes for fluid rendering performance
    if (timeCurrentElRef.current) {
      const min = Math.floor(seconds / 60);
      const sec = Math.floor(seconds % 60);
      const ms = Math.floor((seconds % 1) * 100);
      timeCurrentElRef.current.textContent = `${min}:${sec < 10 ? '0' : ''}${sec}.${ms < 10 ? '0' : ''}${ms}`;
    }

    if (globalSeekElRef.current) {
      globalSeekElRef.current.value = seconds.toString();
    }

    const tempoMap = syncClockRef.current.tempoMap;
    if (syncClockRef.current.buffer) {
      const sampleRate = syncClockRef.current.buffer.sampleRate;
      const currentSample = seconds * sampleRate;
      let activeBeat: TempoMapEntry | null = null;
      for (const beat of tempoMap) {
        if (beat.samplePosition <= currentSample) {
          activeBeat = beat;
        } else {
          break;
        }
      }

      if (activeBeat) {
        if (currentBpmElRef.current) currentBpmElRef.current.textContent = activeBeat.bpm.toFixed(1);
        if (currentBarElRef.current) currentBarElRef.current.textContent = activeBeat.bar !== undefined ? activeBeat.bar.toString() : "-";
        if (currentBeatElRef.current) currentBeatElRef.current.textContent = activeBeat.beat !== undefined ? activeBeat.beat.toString() : "-";
      }

      const percent = (seconds / maxDuration) * 100;
      if (playheadElRef.current) {
        playheadElRef.current.style.left = `${percent}%`;
        playheadElRef.current.style.display = 'block';
      }
    } else {
      const bpmVal = fixedBpmRef.current;
      const beatsVal = fixedBeatsRef.current;
      const beatDuration = 60.0 / bpmVal;
      const barDuration = beatDuration * beatsVal;
      const currentBar = Math.floor(seconds / barDuration) + 1;
      const currentBeat = Math.floor((seconds % barDuration) / beatDuration) + 1;

      if (currentBpmElRef.current) currentBpmElRef.current.textContent = bpmVal.toFixed(1);
      if (currentBarElRef.current) currentBarElRef.current.textContent = currentBar.toString();
      if (currentBeatElRef.current) currentBeatElRef.current.textContent = currentBeat.toString();

      if (playheadElRef.current) {
        playheadElRef.current.style.display = 'none';
      }
    }
  };

  const handleSeekChange = (value: number) => {
    const wasPlaying = isPlayingRef.current;
    if (wasPlaying) {
      pausePlayback();
    }
    playOffsetRef.current = value;
    setPlayOffset(value);
    
    updateUIPlayback(value);
    
    if (wasPlaying) {
      startPlayback();
    }
  };

  // Render visualizer waveform canvas
  useEffect(() => {
    drawClockWaveform();
  }, [syncClock.buffer, syncClock.peaks]);

  // Draw track waveform overview
  useEffect(() => {
    tracks.forEach(track => {
      drawTrackOverview(track);
    });
  }, [tracks]);

  const drawTrackOverview = (track: StemTrack) => {
    const canvas = document.getElementById(`overview-canvas-${track.id}`) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    canvas.width = rect.width * window.devicePixelRatio;
    canvas.height = rect.height * window.devicePixelRatio;
    ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
    
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const overview = track.waveformOverview;
    if (!overview || overview.length === 0) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.15)';
      ctx.font = '11px Outfit';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('波形キャッシュなし', w / 2, h / 2);
      return;
    }

    // Draw waveform peaks
    ctx.strokeStyle = track.color || '#00e5ff';
    ctx.lineWidth = 1;
    ctx.beginPath();

    const channels = track.buffer ? track.buffer.numberOfChannels : 2;
    const valsPerPoint = channels * 2;
    const totalPoints = overview.length / valsPerPoint;
    const amp = h / 2.2;
    const centerY = h / 2;

    for (let x = 0; x < w; x++) {
      const overviewIdx = Math.floor((x / w) * totalPoints) * valsPerPoint;
      if (overviewIdx + 1 < overview.length) {
        // Average/merge multiple channels if stereo, or just take L channel min/max
        let min = overview[overviewIdx];
        let max = overview[overviewIdx + 1];
        if (channels > 1 && overviewIdx + 3 < overview.length) {
          // Merge L and R channel min/max for simple mono visualization
          min = Math.min(overview[overviewIdx], overview[overviewIdx + 2]);
          max = Math.max(overview[overviewIdx + 1], overview[overviewIdx + 3]);
        }
        ctx.moveTo(x, centerY + min * amp);
        ctx.lineTo(x, centerY + max * amp);
      }
    }
    ctx.stroke();
  };

  const drawClockWaveform = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!syncClock.buffer) {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      canvas.width = width;
      canvas.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      ctx.font = '14px Outfit';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('同期クロックデータがロードされていません', width / 2, height / 2);
      return;
    }

    const buffer = syncClock.buffer;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * window.devicePixelRatio;
    canvas.height = rect.height * window.devicePixelRatio;
    ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
    
    const w = rect.width;
    const h = rect.height;

    ctx.fillStyle = '#06070c';
    ctx.fillRect(0, 0, w, h);

    const data = buffer.getChannelData(0);
    const step = Math.ceil(data.length / w);
    const amp = h / 2.2;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();

    for (let i = 0; i < w; i++) {
      let min = 1.0;
      let max = -1.0;
      for (let j = 0; j < step; j++) {
        const datum = data[i * step + j] || 0;
        if (datum < min) min = datum;
        if (datum > max) max = datum;
      }
      ctx.moveTo(i, (1 + min) * amp + (h - amp * 2) / 2);
      ctx.lineTo(i, (1 + max) * amp + (h - amp * 2) / 2);
    }
    ctx.stroke();

    const peaks = syncClock.peaks;
    const totalSamples = buffer.length;
    peaks.forEach(pos => {
      const x = (pos / totalSamples) * w;
      const isDownbeat = syncClock.tempoMap.find(b => b.samplePosition === pos)?.isDownbeat || false;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.strokeStyle = isDownbeat ? '#ff007f' : '#00e5ff';
      ctx.lineWidth = isDownbeat ? 1.5 : 1;
      ctx.stroke();
    });
  };

  // Drag and drop sorting handlers
  const handleDragStart = (index: number) => {
    setDraggedIndex(index);
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === index) return;
    const reordered = [...tracks];
    const item = reordered.splice(draggedIndex, 1)[0];
    reordered.splice(index, 0, item);
    setDraggedIndex(index);
    setTracks(reordered);
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
  };

  // DAW base clock audio generation
  const createWavBlob = (samples: Float32Array, sampleRate: number) => {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    
    const writeString = (v: DataView, offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        v.setUint8(offset + i, str.charCodeAt(i));
      }
    };
    
    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); // Block align
    view.setUint16(34, 16, true); // Bits per sample
    writeString(view, 36, 'data');
    view.setUint32(40, samples.length * 2, true);
    
    let offset = 44;
    for (let i = 0; i < samples.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return new Blob([view], { type: 'audio/wav' });
  };

  const buildDAWClockAssetBlob = (bpm: number, beats: number, sampleRate: number) => {
    const beatSamples = Math.floor(sampleRate * (60.0 / bpm));
    const totalSamples = beatSamples * beats;
    const clockData = new Float32Array(totalSamples);
    
    const burstDuration = 0.03; // 30ms pulse
    const burstSamples = sampleRate * burstDuration;
    
    for (let b = 0; b < beats; b++) {
      const onsetPos = b * beatSamples;
      const isDownbeat = (b === 0);
      const amp = isDownbeat ? 0.9 : 0.45;
      
      for (let s = 0; s < burstSamples; s++) {
        if (onsetPos + s < totalSamples) {
          const env = 1.0 - (s / burstSamples);
          clockData[onsetPos + s] = Math.sin(2 * Math.PI * 1000 * (s / sampleRate)) * amp * env;
        }
      }
    }
    
    return createWavBlob(clockData, sampleRate);
  };

  const handleGeneratorDownload = () => {
    if (!generatorModal) return;
    const blob = buildDAWClockAssetBlob(generatorModal.bpm, generatorModal.beats, generatorModal.sampleRate);
    const filename = `sync_clock_${generatorModal.bpm}bpm_${generatorModal.beats}beats.wav`;
    
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    
    showToast(`${filename} をダウンロードしました。`);
    setGeneratorModal(null);
  };

  // Project Verification Mock Generation
  const generateMockProject = async () => {
    const sampleRate = 44100;
    
    // Define variable tempo signature map:
    // Bar 1: 4/4 @ 120 BPM
    // Bar 2: 3/4 @ 120 BPM
    // Bar 3: 5/4 @ 140 BPM
    // Bar 4: 4/4 @ 100 BPM
    const barConfigs = [
      { beats: 4, bpm: 120.0 },
      { beats: 3, bpm: 120.0 },
      { beats: 5, bpm: 140.0 },
      { beats: 4, bpm: 100.0 }
    ];
    
    const beatOnsets: { samplePosition: number; isDownbeat: boolean; bpm: number; bar: number; beat: number }[] = [];
    let currentSample = 0;
    
    for (let barIdx = 0; barIdx < barConfigs.length; barIdx++) {
      const config = barConfigs[barIdx];
      const barNum = barIdx + 1;
      const beatSamples = Math.floor(sampleRate * (60.0 / config.bpm));
      
      for (let b = 0; b < config.beats; b++) {
        beatOnsets.push({
          samplePosition: currentSample,
          isDownbeat: (b === 0),
          bpm: config.bpm,
          bar: barNum,
          beat: b + 1
        });
        currentSample += beatSamples;
      }
    }
    
    const totalSamples = currentSample;
    
    // 1. Generate Sync Clock Wave
    const clockData = new Float32Array(totalSamples);
    const burstDuration = 0.03;
    const burstSamples = sampleRate * burstDuration;
    
    for (const onset of beatOnsets) {
      const amp = onset.isDownbeat ? 0.9 : 0.45;
      for (let s = 0; s < burstSamples; s++) {
        if (onset.samplePosition + s < totalSamples) {
          const env = 1.0 - (s / burstSamples);
          clockData[onset.samplePosition + s] = Math.sin(2 * Math.PI * 1000 * (s / sampleRate)) * amp * env;
        }
      }
    }
    const clockBlob = createWavBlob(clockData, sampleRate);
    Object.defineProperty(clockBlob, 'name', { value: '_sync_clock.wav', writable: true });
    
    // 2. Generate Kick Drum STEM
    const kickData = new Float32Array(totalSamples);
    const kickDur = 0.15;
    const kickSamples = sampleRate * kickDur;
    for (const onset of beatOnsets) {
      const playKick = onset.isDownbeat || (onset.beat === 3 && (onset.bar === 1 || onset.bar === 3 || onset.bar === 4));
      if (playKick) {
        for (let s = 0; s < kickSamples; s++) {
          if (onset.samplePosition + s < totalSamples) {
            const t = s / sampleRate;
            const freq = 100 - (t / kickDur) * 60; // pitch sweep
            const env = Math.exp(-t * 20);
            kickData[onset.samplePosition + s] = Math.sin(2 * Math.PI * freq * t) * 0.85 * env;
          }
        }
      }
    }
    const kickBlob = createWavBlob(kickData, sampleRate);
    Object.defineProperty(kickBlob, 'name', { value: '01_kick.wav', writable: true });

    // 3. Generate Synth STEM
    const synthData = new Float32Array(totalSamples);
    for (let s = 0; s < totalSamples; s++) {
      const t = s / sampleRate;
      let activeBpm = 120.0;
      for (const onset of beatOnsets) {
        if (onset.samplePosition <= s) {
          activeBpm = onset.bpm;
        }
      }
      const freq = activeBpm > 120 ? 220 : 110;
      const mod = Math.sin(2 * Math.PI * (activeBpm / 60) * t); // Tremolo mod
      const square = Math.sin(2 * Math.PI * freq * t) >= 0 ? 0.25 : -0.25;
      synthData[s] = square * (0.5 + mod * 0.5) * 0.4;
    }
    const synthBlob = createWavBlob(synthData, sampleRate);
    Object.defineProperty(synthBlob, 'name', { value: '02_synth.wav', writable: true });

    // Force Stop Playback
    stopPlayback();
    setTracks([]);

    // Load Clocks & Tracks
    loadSyncClock(clockBlob as File);
    addStemTrack(kickBlob as File);
    addStemTrack(synthBlob as File);
    
    showToast('検証用デモデータを生成してインポートしました。');
  };



  // Export 1PWAV File (Multi-channel WAV with custom '1pwv' metadata chunk)
  const handleExportProject = async () => {
    if (tracks.length === 0) return;

    // Teensy / M8 Profile Validation: maximum 8 stem tracks
    if (exportProfile === 'teensy' && tracks.length > 8) {
      showToast('Teensy / M8 プロファイルは最大8トラックまで対応しています。8本以下に整理してください。');
      return;
    }

    showToast('1PWAVファイルをエクスポートしています...');
    
    try {
      const isTeensyProfile = exportProfile === 'teensy';
      const targetSampleRate = isTeensyProfile ? 44100 : (tracks[0].buffer ? tracks[0].buffer.sampleRate : 44100);

      // Prepare processed track buffers (resample to 44.1kHz if teensy profile and needed)
      const processedTrackBuffers: AudioBuffer[] = [];
      for (const t of tracks) {
        if (!t.buffer) continue;
        if (isTeensyProfile && t.buffer.sampleRate !== 44100) {
          const resampled = await resampleAudioBuffer(t.buffer, 44100);
          processedTrackBuffers.push(resampled);
        } else {
          processedTrackBuffers.push(t.buffer);
        }
      }

      if (processedTrackBuffers.length === 0) {
        showToast('エクスポート可能なトラックバッファがありません。');
        return;
      }

      const sampleCount = processedTrackBuffers[0].length;
      
      if (!syncClock.buffer) {
        generateFixedBpmTempoMap();
      }

      // Calculate total channels and metadata for each track
      let totalChannels = 0;
      const trackMetadataList = tracks.map((t, idx) => {
        const buf = processedTrackBuffers[idx];
        const trackChs = buf ? buf.numberOfChannels : 2;
        const channelIndexStart = totalChannels;
        totalChannels += trackChs;
        
        // Calculate waveformOverview (downsampled L/R interleaved peak values)
        const waveformOverview = (includeOverview && buf) ? calculateOverviewData(buf) : [];
        
        return {
          id: t.id,
          name: t.name,
          channels: trackChs,
          channelIndexStart,
          colorHex: t.color,
          waveformOverview
        };
      });

      const isFixed = syncClock.filename === null;
      const originalSR = tracks[0]?.buffer?.sampleRate || targetSampleRate;
      const srRatio = targetSampleRate / originalSR;
      const manifest = {
        version: isTeensyProfile ? "0.3.0" : "2.0.0",
        exportProfile: exportProfile,
        sampleRate: targetSampleRate,
        totalSamples: sampleCount,
        isFixedBpm: isFixed,
        fixedBpm: isFixed ? fixedBpm : undefined,
        tempoMap: syncClock.tempoMap.map(beat => ({
          samplePosition: Math.round(beat.samplePosition * srRatio),
          bpm: beat.bpm,
          timeSignature: beat.timeSignature,
          bar: beat.bar,
          beat: beat.beat,
          isDownbeat: beat.isDownbeat
        })),
        tracks: trackMetadataList
      };

      const depthVal = parseInt(bitDepth, 10);
      const { headerBuffer } = create1pwavHeader({
        sampleRate: targetSampleRate,
        totalChannels,
        totalSamples: sampleCount,
        bitDepth: depthVal,
        manifest,
        alignSector512: alignSector512
      });

      // Export block-by-block to prevent memory overflow
      const chunks: ArrayBuffer[] = [headerBuffer];
      const blockSize = 65536;
      for (let offset = 0; offset < sampleCount; offset += blockSize) {
        const currentBlockSize = Math.min(blockSize, sampleCount - offset);
        let blockBuffer: ArrayBuffer;

        if (depthVal === 16) {
          blockBuffer = new ArrayBuffer(currentBlockSize * totalChannels * 2);
          const blockView = new DataView(blockBuffer);
          let idx = 0;
          for (let i = 0; i < currentBlockSize; i++) {
            for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
              const track = tracks[tIdx];
              const buf = processedTrackBuffers[tIdx];
              const numTrackChannels = buf ? buf.numberOfChannels : 2;
              const gain = track.volume;
              for (let c = 0; c < numTrackChannels; c++) {
                const channelData = buf ? buf.getChannelData(c) : new Float32Array(sampleCount);
                const floatVal = channelData[offset + i] * gain;
                const intVal = Math.max(-32768, Math.min(32767, Math.round(floatVal * 32767)));
                blockView.setInt16(idx, intVal, true);
                idx += 2;
              }
            }
          }
        } else if (depthVal === 24) {
          blockBuffer = new ArrayBuffer(currentBlockSize * totalChannels * 3);
          const blockView = new DataView(blockBuffer);
          let idx = 0;
          for (let i = 0; i < currentBlockSize; i++) {
            for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
              const track = tracks[tIdx];
              const buf = processedTrackBuffers[tIdx];
              const numTrackChannels = buf ? buf.numberOfChannels : 2;
              const gain = track.volume;
              for (let c = 0; c < numTrackChannels; c++) {
                const channelData = buf ? buf.getChannelData(c) : new Float32Array(sampleCount);
                const floatVal = channelData[offset + i] * gain;
                const intVal = Math.max(-8388608, Math.min(8388607, Math.round(floatVal * 8388607)));
                blockView.setUint8(idx, intVal & 0xFF);
                blockView.setUint8(idx + 1, (intVal >> 8) & 0xFF);
                blockView.setUint8(idx + 2, (intVal >> 16) & 0xFF);
                idx += 3;
              }
            }
          }
        } else { // 32-bit Float
          blockBuffer = new ArrayBuffer(currentBlockSize * totalChannels * 4);
          const blockView = new DataView(blockBuffer);
          let idx = 0;
          for (let i = 0; i < currentBlockSize; i++) {
            for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
              const track = tracks[tIdx];
              const buf = processedTrackBuffers[tIdx];
              const numTrackChannels = buf ? buf.numberOfChannels : 2;
              const gain = track.volume;
              for (let c = 0; c < numTrackChannels; c++) {
                const channelData = buf ? buf.getChannelData(c) : new Float32Array(sampleCount);
                const floatVal = channelData[offset + i] * gain;
                blockView.setFloat32(idx, floatVal, true);
                idx += 4;
              }
            }
          }
        }
        chunks.push(blockBuffer);
      }

      const contentBlob = new Blob(chunks, { type: 'audio/wav' });
      const exportFilename = `${projectName}.1pwav`;

      const url = URL.createObjectURL(contentBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = exportFilename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      showToast(`${exportFilename} をエクスポートしました。`);
    } catch (err) {
      console.error(err);
      showToast('エクスポート中にエラーが発生しました。');
    }
  };

  // Import 1PWAV File
  const handleImportProject = async (file: File) => {
    showToast('1PWAVファイルをインポートしています...');
    stopPlayback();
    tracks.forEach(t => {
      if (t.gainNode) t.gainNode.disconnect();
    });
    setTracks([]);

    try {
      const chunkInfo = await parse1pwavFile(file);
      const { metadata, format } = chunkInfo;

      setProjectName(file.name.replace(/\.[^/.]+$/, ""));
      if (format.bitsPerSample) {
        setBitDepth(format.bitsPerSample.toString());
      }

      const trackBuffers = await deinterleave1pwav(file, chunkInfo, (progress) => {
        showToast(`デインターリーブ中: ${Math.round(progress * 100)}%`);
      });

      const loadedTracks: StemTrack[] = [];
      const sampleRate = format.sampleRate;

      // Restore Sync Clock from metadata tempoMap
      const isFixedBpm = metadata.isFixedBpm === true || (metadata.isFixedBpm === undefined && (!metadata.tempoMap || metadata.tempoMap.length === 0 || metadata.tempoMap.every((entry: any) => entry.bpm === metadata.tempoMap[0].bpm)));

      if (isFixedBpm) {
        const importedBpm = metadata.fixedBpm || (metadata.tempoMap && metadata.tempoMap[0] ? metadata.tempoMap[0].bpm : 120.0);
        setFixedBpm(importedBpm);
        let importedBeats = 4;
        if (metadata.tempoMap && metadata.tempoMap[0] && metadata.tempoMap[0].timeSignature) {
          importedBeats = metadata.tempoMap[0].timeSignature[0];
        }
        setFixedBeats(importedBeats);
        setSyncClock({
          filename: null,
          blob: null,
          buffer: null,
          peaks: [],
          tempoMap: metadata.tempoMap || []
        });
      } else if (metadata.tempoMap) {
        const peaks = metadata.tempoMap.map((entry: any) => entry.samplePosition);
        let totalSamples = metadata.totalSamples || 0;
        const clockSampleRate = metadata.sampleRate || 44100;

        if (totalSamples === 0 && trackBuffers && trackBuffers[0] && trackBuffers[0][0]) {
          totalSamples = trackBuffers[0][0].length;
        }
        
        let syncClockDecodedBuffer: AudioBuffer | null = null;
        let syncClockBlob: Blob | null = null;

        if (totalSamples > 0) {
          const clockData = synthesizeSyncClockBuffer(metadata.tempoMap, totalSamples, clockSampleRate);
          syncClockBlob = createWavBlob(clockData, clockSampleRate);
          Object.defineProperty(syncClockBlob, 'name', { value: '_sync_clock.wav', writable: true });

          if (!audioCtxRef.current) {
            initAudio();
          }
          if (audioCtxRef.current) {
            const audioCtx = audioCtxRef.current;
            syncClockDecodedBuffer = audioCtx.createBuffer(1, totalSamples, clockSampleRate);
            syncClockDecodedBuffer.getChannelData(0).set(clockData);
          }
        }

        setSyncClock({
          filename: syncClockBlob ? '_sync_clock.wav' : null,
          blob: syncClockBlob,
          buffer: syncClockDecodedBuffer,
          peaks: peaks,
          tempoMap: metadata.tempoMap
        });
      }

      for (let tIdx = 0; tIdx < metadata.tracks.length; tIdx++) {
        const trackMeta = metadata.tracks[tIdx];
        const channelData = trackBuffers[tIdx];

        const stemBlob = createMultiChannelWavBlob(channelData, sampleRate);
        const stemFilename = `${trackMeta.name || 'track_' + tIdx}.wav`;
        Object.defineProperty(stemBlob, 'name', { value: stemFilename, writable: true });

        const gainNode = audioCtxRef.current
          ? audioCtxRef.current.createGain()
          : (() => {
              initAudio();
              return audioCtxRef.current!.createGain();
            })();
        
        gainNode.gain.value = 0.8;
        gainNode.connect(audioCtxRef.current!.destination);

        const newTrack: StemTrack = {
          id: trackMeta.id || 'track_' + Math.random().toString(36).substring(2, 11),
          name: trackMeta.name || stemFilename.replace(/\.[^/.]+$/, ""),
          filename: stemFilename,
          blob: stemBlob,
          buffer: null,
          color: trackMeta.colorHex || '#00e5ff',
          volume: 0.8,
          muted: false,
          soloed: false,
          plugins: [],
          gainNode,
          waveformOverview: trackMeta.waveformOverview || []
        };

        const arrayBuffer = await stemBlob.arrayBuffer();
        const decodedBuffer = await decodeWavDirectly(arrayBuffer, audioCtxRef.current!);
        newTrack.buffer = decodedBuffer;
        loadedTracks.push(newTrack);
      }

      setTracks(loadedTracks);
      showToast('1PWAVプロジェクトの読み込みが完了しました！');
    } catch (err) {
      console.error(err);
      showToast(`インポートに失敗しました: ${(err as Error).message}`);
    }
  };



  // Project Metrics
  const anySoloActive = tracks.some(t => t.soloed);

  const sampleCount = syncClock.buffer
    ? syncClock.buffer.length
    : (tracks.length > 0 && tracks[0].buffer ? tracks[0].buffer.length : 0);

  const duration = syncClock.buffer
    ? syncClock.buffer.duration
    : (tracks.length > 0 && tracks[0].buffer ? tracks[0].buffer.duration : 0);

  const min = Math.floor(duration / 60);
  const sec = Math.floor(duration % 60);
  const durationStr = `${min}:${sec < 10 ? '0' : ''}${sec}`;

  return (
    <>
      <div className="glass-bg"></div>
      <div className="app-container">
        
        {/* Header Section */}
        <header className="main-header">
          <div className="logo-area">
            <span className="material-icons-round logo-icon">blur_on</span>
            <div className="logo-text">
              <h1>1PWAV Builder</h1>
              <p>Live Performance Environment Project Editor (v{version})</p>
            </div>
          </div>

          <div className="global-controls">
            <button className="btn secondary" onClick={generateMockProject}>
              <span className="material-icons-round">construction</span>
              <span>検証用モック生成</span>
            </button>
            <button className="btn secondary" onClick={() => setGeneratorModal({ isOpen: true, bpm: 120.0, beats: 4, sampleRate: 44100 })}>
              <span className="material-icons-round">download</span>
              <span>ベースクロックDL</span>
            </button>
            <button className="btn secondary" onClick={() => document.getElementById('file-import-input')?.click()}>
              <span className="material-icons-round">folder_open</span>
              <span>.1pwav インポート</span>
            </button>
            <input
              type="file"
              id="file-import-input"
              accept=".1pwav"
              style={{ display: 'none' }}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  handleImportProject(e.target.files[0]);
                }
              }}
            />
            <button className="btn primary" disabled={tracks.length === 0} onClick={handleExportProject}>
              <span className="material-icons-round">download</span>
              <span>.1pwav エクスポート</span>
            </button>
          </div>
        </header>

        {/* Project Metrics Summary Card */}
        <section className="project-info-card glass-panel">
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="project-name">プロジェクト名</label>
              <input
                type="text"
                id="project-name"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="プロジェクト名を入力"
              />
            </div>
            <div className="form-group">
              <label htmlFor="1pwav-version">フォーマットバージョン</label>
              <input type="text" id="1pwav-version" value={version} readOnly />
            </div>
            <div className="form-group">
              <label htmlFor="fixed-bpm">固定BPM (クロックなし時)</label>
              <input
                type="number"
                id="fixed-bpm"
                value={fixedBpm}
                disabled={syncClock.buffer !== null}
                min="20"
                max="300"
                step="0.1"
                onChange={(e) => setFixedBpm(parseFloat(e.target.value) || 120.0)}
                style={{
                  background: 'rgba(0, 0, 0, 0.2)',
                  border: '1px solid var(--panel-border)',
                  borderRadius: '10px',
                  padding: '10px 14px',
                  color: 'var(--text-primary)',
                  fontFamily: 'inherit',
                  fontSize: '0.95rem'
                }}
              />
            </div>
            <div className="form-group">
              <label htmlFor="fixed-beats">拍数 (Time Signature)</label>
              <input
                type="number"
                id="fixed-beats"
                value={fixedBeats}
                disabled={syncClock.buffer !== null}
                min="1"
                max="16"
                step="1"
                onChange={(e) => setFixedBeats(parseInt(e.target.value) || 4)}
                style={{
                  background: 'rgba(0, 0, 0, 0.2)',
                  border: '1px solid var(--panel-border)',
                  borderRadius: '10px',
                  padding: '10px 14px',
                  color: 'var(--text-primary)',
                  fontFamily: 'inherit',
                  fontSize: '0.95rem'
                }}
              />
            </div>
            <div className="form-group">
              <label htmlFor="bit-depth">書き出しビット深度</label>
              <select
                id="bit-depth"
                value={bitDepth}
                onChange={(e) => setBitDepth(e.target.value)}
                style={{
                  background: 'rgba(0, 0, 0, 0.2)',
                  border: '1px solid var(--panel-border)',
                  borderRadius: '10px',
                  padding: '10px 14px',
                  color: 'var(--text-primary)',
                  fontFamily: 'inherit',
                  fontSize: '0.95rem',
                  height: '44px',
                  cursor: 'pointer',
                  width: '100%'
                }}
              >
                <option value="16">16-bit PCM (Integer)</option>
                <option value="24">24-bit PCM (Integer)</option>
                <option value="32">32-bit Float (WAV)</option>
              </select>
            </div>
            <div className="form-group">
              <label htmlFor="export-profile">エクスポートプロファイル</label>
              <select
                id="export-profile"
                value={exportProfile}
                onChange={(e) => {
                  const p = e.target.value as 'standard' | 'teensy';
                  setExportProfile(p);
                  if (p === 'teensy') {
                    setAlignSector512(true);
                    setIncludeOverview(false);
                  } else {
                    setAlignSector512(false);
                    setIncludeOverview(true);
                  }
                }}
                style={{
                  background: 'rgba(0, 0, 0, 0.2)',
                  border: '1px solid var(--panel-border)',
                  borderRadius: '10px',
                  padding: '10px 14px',
                  color: 'var(--text-primary)',
                  fontFamily: 'inherit',
                  fontSize: '0.95rem',
                  height: '44px',
                  cursor: 'pointer',
                  width: '100%'
                }}
              >
                <option value="standard">標準 (v2.0.0 / iOS・JUCE)</option>
                <option value="teensy">Teensy 4.1 / M8 互換 (最大8ch, 44.1kHz)</option>
              </select>
            </div>
            {exportProfile === 'teensy' && (
              <div className="teensy-profile-options" style={{ gridColumn: '1 / -1' }}>
                <label>
                  <input
                    type="checkbox"
                    id="opt-align-512"
                    checked={alignSector512}
                    onChange={(e) => setAlignSector512(e.target.checked)}
                  />
                  <span>SDカード 512B セクタ整列 (JUNKパディング)</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    id="opt-include-overview"
                    checked={includeOverview}
                    onChange={(e) => setIncludeOverview(e.target.checked)}
                  />
                  <span>波形プレビュー (Overview) を含める</span>
                </label>
              </div>
            )}
            <div className="form-group stats-group">
              <div>サンプル数: <span id="stat-samples">{sampleCount.toLocaleString()}</span></div>
              <div>総再生時間: <span id="stat-duration">{durationStr}</span></div>
              <div>検出ビート数: <span id="stat-beats">{syncClock.tempoMap.length}</span></div>
            </div>
          </div>
        </section>

        {/* Main Workspace Layout */}
        <div className="editor-layout">
          
          {/* Left Pane: Sync Clock and Wave Preview */}
          <div className="left-pane">
            <div className="drop-card glass-panel">
              <h2 className="section-title">
                <span className="material-icons-round">alarm</span>
                <span>同期クロック入力</span>
              </h2>
              
              {!syncClock.filename ? (
                <div
                  className="dropzone"
                  onClick={() => document.getElementById('file-clock-input')?.click()}
                  onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add('dragover'); }}
                  onDragLeave={(e) => { e.preventDefault(); e.currentTarget.classList.remove('dragover'); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.currentTarget.classList.remove('dragover');
                    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                      loadSyncClock(e.dataTransfer.files[0]);
                    }
                  }}
                >
                  <span className="material-icons-round dz-icon">waves</span>
                  <p className="dz-text">_sync_clock.wav をドラッグ＆ドロップ</p>
                  <p className="dz-sub">またはクリックしてファイルを選択</p>
                  <input
                    type="file"
                    id="file-clock-input"
                    accept="audio/wav"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        loadSyncClock(e.target.files[0]);
                      }
                    }}
                  />
                </div>
              ) : (
                <div className="file-info">
                  <div className="file-info-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="material-icons-round file-icon">check_circle</span>
                      <span className="filename">{syncClock.filename}</span>
                    </div>
                    <button
                      className="btn-remove-track"
                      onClick={removeClock}
                      title="同期クロックを削除"
                      style={{
                        width: '28px',
                        height: '28px',
                        padding: 0,
                        minHeight: 'auto',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: 'transparent',
                        border: 'none',
                        cursor: 'pointer'
                      }}
                    >
                      <span className="material-icons-round" style={{ fontSize: '1.1rem' }}>delete</span>
                    </button>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0 0 12px 6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span className="material-icons-round" style={{ fontSize: '1rem', color: 'var(--accent-cyan)' }}>speed</span>
                    <span>SR: <strong style={{ color: '#fff' }}>{syncClock.buffer?.sampleRate || '--'} Hz</strong></span>
                  </div>
                  
                  <div className="analyzer-settings">
                    <div className="setting-row">
                      <label htmlFor="param-threshold">検出閾値 (Threshold): <span>{threshold.toFixed(2)}</span></label>
                      <input
                        type="range"
                        id="param-threshold"
                        min="0.01"
                        max="0.99"
                        step="0.01"
                        value={threshold}
                        onChange={(e) => setThreshold(parseFloat(e.target.value))}
                      />
                    </div>
                    <div className="setting-row">
                      <label htmlFor="param-min-bpm">最小BPM: <span>{minBpm}</span></label>
                      <input
                        type="range"
                        id="param-min-bpm"
                        min="40"
                        max="120"
                        step="1"
                        value={minBpm}
                        onChange={(e) => setMinBpm(parseInt(e.target.value) || 60)}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Sync Analysis Preview Visualizer */}
            <div className="visualizer-card glass-panel">
              <h2 className="section-title">
                <span className="material-icons-round">insights</span>
                <span>同期解析プレビュー</span>
              </h2>
              <div className="canvas-container">
                <canvas ref={canvasRef} id="clock-canvas"></canvas>
                <div ref={playheadElRef} className="playhead" style={{ display: 'none' }}></div>
              </div>
              <div className="legend">
                <span className="legend-item"><span className="color-dot downbeat"></span>ダウンビート(100%振幅)</span>
                <span className="legend-item"><span className="color-dot onbeat"></span>オンビート(50%振幅)</span>
                <span className="legend-item"><span className="color-dot waveform"></span>クロック波形</span>
              </div>
            </div>
          </div>

          {/* Right Pane: Multi-track Mixer and STEMs list */}
          <div className="right-pane">
            <div className="stems-card glass-panel">
              <div className="stems-header">
                <h2 className="section-title">
                  <span className="material-icons-round">audio_file</span>
                  <span>STEM トラックリスト</span>
                </h2>
                <button
                  className="btn icon-btn"
                  title="STEMファイルを追加"
                  onClick={() => document.getElementById('file-stems-input')?.click()}
                >
                  <span className="material-icons-round">add</span>
                </button>
                <input
                  type="file"
                  id="file-stems-input"
                  accept="audio/wav"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files) {
                      for (let i = 0; i < e.target.files.length; i++) {
                        addStemTrack(e.target.files[i]);
                      }
                    }
                  }}
                />
              </div>

              {/* STEM mini dropzone */}
              <div
                className="dropzone-mini"
                onClick={() => document.getElementById('file-stems-input')?.click()}
                onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add('dragover'); }}
                onDragLeave={(e) => { e.preventDefault(); e.currentTarget.classList.remove('dragover'); }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.currentTarget.classList.remove('dragover');
                  if (e.dataTransfer.files) {
                    for (let i = 0; i < e.dataTransfer.files.length; i++) {
                      addStemTrack(e.dataTransfer.files[i]);
                    }
                  }
                }}
              >
                <span className="material-icons-round dz-icon-sm">arrow_upward</span>
                <p>STEM wavファイルを複数ドロップして追加</p>
              </div>

              {/* Playback Control Bar */}
              <div className="transport-bar">
                <button className="btn play-btn" disabled={tracks.length === 0} onClick={isPlaying ? pausePlayback : startPlayback}>
                  <span className="material-icons-round">{isPlaying ? 'pause' : 'play_arrow'}</span>
                </button>
                <button className="btn play-btn" disabled={tracks.length === 0} onClick={stopPlayback}>
                  <span className="material-icons-round">stop</span>
                </button>
                <div className="time-display">
                  <span ref={timeCurrentElRef}>0:00.00</span>
                  <span className="divider">/</span>
                  <span ref={timeTotalElRef}>{durationStr}.00</span>
                </div>
                <div className="tempo-display">
                  <span className="lbl">BPM:</span>
                  <span ref={currentBpmElRef}>--.-</span>
                  <span className="lbl bar-lbl">BAR:</span>
                  <span ref={currentBarElRef}>-</span>
                  <span className="lbl beat-lbl">BEAT:</span>
                  <span ref={currentBeatElRef}>-</span>
                </div>
                <input
                  type="range"
                  ref={globalSeekElRef}
                  min="0"
                  max={duration}
                  step="0.01"
                  defaultValue="0"
                  className="seek-slider"
                  onChange={(e) => handleSeekChange(parseFloat(e.target.value))}
                />
              </div>

              {/* Teensy 8-track limit warning banner */}
              {exportProfile === 'teensy' && tracks.length > 8 && (
                <div className="teensy-warning-banner">
                  <span className="material-icons-round" style={{ color: 'var(--danger-color)' }}>warning</span>
                  <div>
                    <strong>Teensy / M8 トラック上限超過:</strong> 現在 {tracks.length} トラック登録されています。Teensy 4.1 / M8 互換モードでは最大8トラックまで対応しています。9本目以降のトラックはM8への出力時にスキップされるかエラーになります。
                  </div>
                </div>
              )}

              {/* Stem Track Listing */}
              <div className="track-list">
                {tracks.length === 0 ? (
                  <div className="empty-state">
                    <span className="material-icons-round">library_music</span>
                    <p>STEMファイルがロードされていません。</p>
                    <p className="sub">上の「検証用モック生成」をクリックするか、WAVファイルをドロップしてください。</p>
                  </div>
                ) : (
                  tracks.map((track, index) => {
                    const clockSR = syncClock.buffer?.sampleRate;
                    const trackSR = track.buffer?.sampleRate;
                    const hasSrDiscrepancy = clockSR && trackSR && clockSR !== trackSR;
                    const firstTrackSR = tracks[0].buffer?.sampleRate;
                    const hasStemsSrDiscrepancy = !clockSR && firstTrackSR && trackSR && firstTrackSR !== trackSR;
                    const showSrError = hasSrDiscrepancy || hasStemsSrDiscrepancy;

                    return (
                      <div
                        key={track.id}
                        id={`card-${track.id}`}
                        className={`track-card ${track.muted ? 'muted' : ''} ${anySoloActive && !track.soloed ? 'solo-inactive' : ''} ${draggedIndex === index ? 'dragging' : ''}`}
                        draggable
                        onDragStart={() => handleDragStart(index)}
                        onDragOver={(e) => handleDragOver(e, index)}
                        onDragEnd={handleDragEnd}
                      >
                        {/* Sort Handle */}
                        <div className="drag-handle" style={{ cursor: 'grab', display: 'flex', alignItems: 'center', paddingRight: '6px' }}>
                          <span className="material-icons-round">drag_indicator</span>
                        </div>

                        {/* Color Bar */}
                        <div className="color-bar" style={{ backgroundColor: track.color }} title="表示色の変更">
                          <input
                            type="color"
                            className="color-picker-input"
                            value={track.color}
                            onChange={(e) => {
                              const val = e.target.value;
                              setTracks(prev => prev.map(t => t.id === track.id ? { ...t, color: val } : t));
                            }}
                          />
                        </div>

                        {/* Waveform Preview Canvas */}
                        <div className="track-waveform-preview" style={{ flex: '1', height: '40px', margin: '0 12px', background: '#090a10', borderRadius: '4px', overflow: 'hidden', position: 'relative', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
                          <canvas 
                            id={`overview-canvas-${track.id}`} 
                            style={{ width: '100%', height: '100%', display: 'block' }}
                          />
                        </div>

                        {/* Track details (Title input & stats & volume slider) */}
                        <div className="track-details">
                          <div className="track-meta" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            {exportProfile === 'teensy' && (
                              <span
                                className={`m8-slot-badge ${index >= 8 ? 'warning' : ''}`}
                                title={index < 8 ? `M8 USB Audio 出力 CH ${index + 1}` : 'M8 再生対象外'}
                              >
                                {index < 8 ? `M8 CH ${index + 1}` : `CH ${index + 1} (超過)`}
                              </span>
                            )}
                            <input
                              type="text"
                              className="track-name-input"
                              value={track.name}
                              onChange={(e) => {
                                const val = e.target.value;
                                setTracks(prev => prev.map(t => t.id === track.id ? { ...t, name: val } : t));
                              }}
                            />
                            <span className="track-duration-stat">
                              {track.buffer ? `${(track.buffer.length / 1000).toFixed(1)}k smpl` : '読み込み中...'}
                              <span style={{ fontWeight: 600, color: showSrError ? 'var(--danger-color)' : 'var(--text-secondary)' }}>
                                {trackSR ? ` | ${trackSR} Hz` : ''}
                                {showSrError ? ' (不一致)' : ''}
                              </span>
                            </span>
                          </div>
                          <div className="track-vol-ctrl">
                            <span className="material-icons-round">volume_down</span>
                            <input
                              type="range"
                              className="track-vol-slider"
                              min="0"
                              max="1"
                              step="0.01"
                              value={track.volume}
                              onChange={(e) => handleVolumeChange(track.id, parseFloat(e.target.value))}
                            />
                          </div>
                        </div>

                        {/* Controls (Mute, Solo, Volume, Delete) */}
                        <div className="track-actions">
                          <button
                            className={`mute-btn ${track.muted ? 'active' : ''}`}
                            onClick={() => handleMuteToggle(track.id)}
                          >
                            M
                          </button>
                          <button
                            className={`solo-btn ${track.soloed ? 'active' : ''}`}
                            onClick={() => handleSoloToggle(track.id)}
                          >
                            S
                          </button>
                          <button className="btn-remove-track" onClick={() => removeTrack(track.id)} title="トラックを削除">
                            <span className="material-icons-round">delete</span>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer with OSS Documentation & License Links */}
        <footer className="app-footer">
          <div className="footer-meta">
            <span>1PWAV Builder v{version}</span>
            <span className="footer-divider">•</span>
            <span>MIT License</span>
          </div>
          <nav className="footer-links" aria-label="Documentation and License">
            <button type="button" className="footer-link-btn" onClick={() => setDocModal('readme')}>
              <span className="material-icons-round">description</span>
              <span>README</span>
            </button>
            <button type="button" className="footer-link-btn" onClick={() => setDocModal('license')}>
              <span className="material-icons-round">gavel</span>
              <span>LICENSE</span>
            </button>
            <a className="footer-link-btn" href={repoUrl} target="_blank" rel="noopener noreferrer">
              <span className="material-icons-round">code</span>
              <span>GitHub</span>
            </a>
          </nav>
        </footer>
      </div>

      {/* README / LICENSE Viewer Modal */}
      {docModal && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={docModal === 'readme' ? 'README.md' : 'LICENSE'}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDocModal(null);
          }}
        >
          <div className="modal glass-panel doc-modal">
            <div className="modal-header">
              <h3>
                <span className="material-icons-round">
                  {docModal === 'readme' ? 'description' : 'gavel'}
                </span>
                {docModal === 'readme' ? 'README.md' : 'MIT License'}
              </h3>
              <div className="doc-modal-actions">
                <a
                  className="footer-link-btn"
                  href={docModal === 'readme' ? './README.md' : './LICENSE'}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="material-icons-round">open_in_new</span>
                  <span>Raw</span>
                </a>
                <a
                  className="footer-link-btn"
                  href={`${repoUrl}/blob/main/${docModal === 'readme' ? 'README.md' : 'LICENSE'}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="material-icons-round">code</span>
                  <span>GitHub</span>
                </a>
                <button type="button" className="btn icon-btn" onClick={() => setDocModal(null)} aria-label="閉じる">
                  <span className="material-icons-round">close</span>
                </button>
              </div>
            </div>
            <div className="modal-body">
              <pre className="doc-modal-content">
                {docModal === 'readme' ? readmeText : licenseText}
              </pre>
            </div>
          </div>
        </div>
      )}



      {/* Clock Asset Generator Modal */}
      {generatorModal && (
        <div className="modal-overlay">
          <div className="modal glass-panel" style={{ width: '450px', maxWidth: '95%' }}>
            <div className="modal-header">
              <h3>
                <span className="material-icons-round">download</span>
                クロック素材ジェネレーター
              </h3>
              <button className="btn icon-btn" onClick={() => setGeneratorModal(null)}>
                <span className="material-icons-round">close</span>
              </button>
            </div>
            <div className="modal-body">
              <p className="sub-desc" style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '16px', lineHeight: 1.4 }}>
                DAW（Ableton Live等）でロングセットの同期クロックを配置・作成するための、1小節分のベースクロックWAV素材を生成します。
              </p>
              
              <div className="form-group" style={{ marginBottom: '12px' }}>
                <label htmlFor="gen-bpm">BPM (テンポ)</label>
                <input
                  type="number"
                  id="gen-bpm"
                  value={generatorModal.bpm}
                  min="20"
                  max="300"
                  step="0.1"
                  onChange={(e) => setGeneratorModal(prev => ({ ...prev!, bpm: parseFloat(e.target.value) || 120.0 }))}
                />
              </div>
              
              <div className="form-group" style={{ marginBottom: '12px' }}>
                <label htmlFor="gen-beats">1小節あたりの拍数 (Beats)</label>
                <input
                  type="number"
                  id="gen-beats"
                  value={generatorModal.beats}
                  min="1"
                  max="32"
                  onChange={(e) => setGeneratorModal(prev => ({ ...prev!, beats: parseInt(e.target.value) || 4 }))}
                />
              </div>

              <div className="form-group" style={{ marginBottom: '20px' }}>
                <label htmlFor="gen-sr">サンプリングレート</label>
                <select
                  id="gen-sr"
                  value={generatorModal.sampleRate}
                  onChange={(e) => setGeneratorModal(prev => ({ ...prev!, sampleRate: parseInt(e.target.value) || 44100 }))}
                >
                  <option value="44100">44100 Hz</option>
                  <option value="48000">48000 Hz</option>
                </select>
              </div>

              <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '10px' }}>
                <button className="btn primary" onClick={handleGeneratorDownload}>
                  <span className="material-icons-round">download_for_offline</span>
                  <span>素材WAVをダウンロード</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Global Toast Notification */}
      <div className={`toast ${toast.visible ? 'show' : ''}`}>{toast.message}</div>
    </>
  );
}
