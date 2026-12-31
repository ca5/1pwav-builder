import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import App, { parse1pwavFile, deinterleave1pwav, synthesizeSyncClockBuffer, create1pwavHeader, resampleAudioBuffer } from './App';

if (typeof Blob !== 'undefined') {
  if (!Blob.prototype.arrayBuffer) {
    Blob.prototype.arrayBuffer = function(this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(this);
      });
    };
  }
  if (!Blob.prototype.text) {
    Blob.prototype.text = function(this: Blob) {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsText(this);
      });
    };
  }
}

describe('1PWAV Builder React App tests', () => {
  beforeEach(() => {
    // 1. Mock Web Audio API
    const mockAudioContext = vi.fn().mockImplementation(() => ({
      currentTime: 0,
      createGain: vi.fn().mockReturnValue({
        gain: { value: 1, setValueAtTime: vi.fn() },
        connect: vi.fn()
      }),
      destination: {},
      decodeAudioData: vi.fn()
    }));

    window.AudioContext = mockAudioContext as any;
    (window as any).webkitAudioContext = mockAudioContext;

    // 2. Mock JSZip
    (window as any).JSZip = vi.fn().mockImplementation(() => ({
      file: vi.fn(),
      folder: vi.fn().mockReturnValue({
        file: vi.fn()
      }),
      generateAsync: vi.fn().mockResolvedValue(new Blob([], { type: 'application/zip' }))
    })) as any;
    ((window as any).JSZip as any).loadAsync = vi.fn();

    // 3. Mock Canvas 2D Context
    window.HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn()
    }) as any;

    // 4. Mock URLs
    window.URL.createObjectURL = vi.fn().mockReturnValue('blob:http://localhost/test');
    window.URL.revokeObjectURL = vi.fn();
  });

  it('should render the app header and title', () => {
    const { container } = render(<App />);
    const title = container.querySelector('.logo-text h1');
    expect(title).toBeDefined();
    expect(title?.textContent).toBe('1PWAV Builder');
  });

  it('should enable fixedBpm input when sync clock is empty', () => {
    const { container } = render(<App />);
    const fixedBpmInput = container.querySelector('#fixed-bpm') as HTMLInputElement;
    expect(fixedBpmInput).toBeDefined();
    expect(fixedBpmInput.disabled).toBe(false);
  });

  it('should display initial stat metrics as 0', () => {
    const { container } = render(<App />);
    const statSamples = container.querySelector('#stat-samples');
    const statDuration = container.querySelector('#stat-duration');
    const statBeats = container.querySelector('#stat-beats');

    expect(statSamples?.textContent).toBe('0');
    expect(statDuration?.textContent).toBe('0:00');
    expect(statBeats?.textContent).toBe('0');
  });

  it('should open README and LICENSE viewer modals from footer', () => {
    const { getByRole, queryByRole } = render(<App />);

    fireEvent.click(getByRole('button', { name: /README/i }));
    const readmeDialog = getByRole('dialog', { name: 'README.md' });
    expect(readmeDialog.textContent).toContain('# 1PWAV Builder');

    fireEvent.click(getByRole('button', { name: '閉じる' }));
    expect(queryByRole('dialog')).toBeNull();

    fireEvent.click(getByRole('button', { name: /LICENSE/i }));
    const licenseDialog = getByRole('dialog', { name: 'LICENSE' });
    expect(licenseDialog.textContent).toContain('MIT License');
  });
});

describe('1PWAV Format Roundtrip', () => {
  const bitDepths = [16, 24, 32];
  
  bitDepths.forEach(depth => {
    it(`should correctly interleave tracks into a ${depth}-bit 1pwav file and then deinterleave it back`, async () => {
      // 1. Prepare dummy track data
      const sampleRate = 44100;
      const sampleCount = 1000;
      
      const track1Data = new Float32Array(sampleCount);
      const track2L = new Float32Array(sampleCount);
      const track2R = new Float32Array(sampleCount);
      
      for (let i = 0; i < sampleCount; i++) {
        track1Data[i] = Math.sin(i * 0.1) * 0.5;
        track2L[i] = Math.cos(i * 0.1) * 0.3;
        track2R[i] = Math.sin(i * 0.2) * 0.4;
      }
      
      // Track 1 (1 channel / mono), Track 2 (2 channels / stereo)
      const tracksMock = [
        {
          id: 'track1',
          name: 'MonoTrack',
          volume: 0.8,
          color: '#ff0000',
          buffer: {
            numberOfChannels: 1,
            sampleRate,
            length: sampleCount,
            getChannelData: (_ch: number) => track1Data
          }
        },
        {
          id: 'track2',
          name: 'StereoTrack',
          volume: 0.9,
          color: '#00ff00',
          buffer: {
            numberOfChannels: 2,
            sampleRate,
            length: sampleCount,
            getChannelData: (ch: number) => ch === 0 ? track2L : track2R
          }
        }
      ];

      const tempoMapMock = [
        { samplePosition: 0, bpm: 120.0, timeSignature: [4, 4] as [number, number], bar: 1, beat: 1, isDownbeat: true }
      ];

      // 2. Perform mock export (similar to handleExportProject but returns Blob)
      const totalChannels = 3; // Mono (1) + Stereo (2)
      const trackMetadataList = [
        { id: 'track1', name: 'MonoTrack', channels: 1, channelIndexStart: 0, colorHex: '#ff0000' },
        { id: 'track2', name: 'StereoTrack', channels: 2, channelIndexStart: 1, colorHex: '#00ff00' }
      ];

      const manifest = {
        version: "0.3.0",
        sampleRate,
        totalSamples: sampleCount,
        isFixedBpm: false,
        fixedBpm: undefined,
        tempoMap: tempoMapMock,
        tracks: trackMetadataList
      };

      const jsonStr = JSON.stringify(manifest, null, 2);
      const jsonBytes = new TextEncoder().encode(jsonStr);
      const padding = jsonBytes.length % 2 !== 0 ? 1 : 0;
      
      const isFloat = depth === 32;
      const bytesPerSample = depth === 24 ? 3 : (depth === 16 ? 2 : 4);
      const wFormatTag = isFloat ? 3 : 1;
      const fmtChunkSize = isFloat ? 18 : 16;
      
      const dataSize = sampleCount * totalChannels * bytesPerSample;
      const riffSize = 4 + 8 + fmtChunkSize + 8 + jsonBytes.length + padding + 8 + dataSize;
      
      const headerSize = 12 + 8 + fmtChunkSize + 8 + jsonBytes.length + padding + 8;
      const headerBuffer = new ArrayBuffer(headerSize);
      const headerView = new DataView(headerBuffer);
      
      const writeString = (v: DataView, offset: number, str: string) => {
        for (let i = 0; i < str.length; i++) {
          v.setUint8(offset + i, str.charCodeAt(i));
        }
      };

      writeString(headerView, 0, 'RIFF');
      headerView.setUint32(4, riffSize, true);
      writeString(headerView, 8, 'WAVE');

      writeString(headerView, 12, 'fmt ');
      headerView.setUint32(16, fmtChunkSize, true);
      headerView.setUint16(20, wFormatTag, true);
      headerView.setUint16(22, totalChannels, true);
      headerView.setUint32(24, sampleRate, true);
      headerView.setUint32(28, sampleRate * totalChannels * bytesPerSample, true);
      headerView.setUint16(32, totalChannels * bytesPerSample, true);
      headerView.setUint16(34, depth, true);
      if (isFloat) {
        headerView.setUint16(36, 0, true);
      }

      const metaOffset = 12 + 8 + fmtChunkSize;
      writeString(headerView, metaOffset, '1pwv');
      headerView.setUint32(metaOffset + 4, jsonBytes.length, true);
      
      const u8Header = new Uint8Array(headerBuffer);
      u8Header.set(jsonBytes, metaOffset + 8);
      
      let headerOffset = metaOffset + 8 + jsonBytes.length;
      if (padding > 0) {
        headerView.setUint8(headerOffset, 0);
        headerOffset += 1;
      }

      writeString(headerView, headerOffset, 'data');
      headerView.setUint32(headerOffset + 4, dataSize, true);

      const chunks: ArrayBuffer[] = [headerBuffer];
      const blockBuffer = new ArrayBuffer(sampleCount * totalChannels * bytesPerSample);
      const blockView = new DataView(blockBuffer);
      
      // Interleave with gain applied
      let idx = 0;
      for (let i = 0; i < sampleCount; i++) {
        for (const track of tracksMock) {
          const numTrackChannels = track.buffer.numberOfChannels;
          const gain = track.volume;
          
          for (let c = 0; c < numTrackChannels; c++) {
            const channelData = track.buffer.getChannelData(c);
            const floatVal = channelData[i] * gain;
            
            if (depth === 16) {
              const intVal = Math.max(-32768, Math.min(32767, Math.round(floatVal * 32767)));
              blockView.setInt16(idx, intVal, true);
              idx += 2;
            } else if (depth === 24) {
              const intVal = Math.max(-8388608, Math.min(8388607, Math.round(floatVal * 8388607)));
              blockView.setUint8(idx, intVal & 0xFF);
              blockView.setUint8(idx + 1, (intVal >> 8) & 0xFF);
              blockView.setUint8(idx + 2, (intVal >> 16) & 0xFF);
              idx += 3;
            } else { // 32-bit Float
              blockView.setFloat32(idx, floatVal, true);
              idx += 4;
            }
          }
        }
      }
      chunks.push(blockBuffer);

      const contentBlob = new Blob(chunks, { type: 'audio/wav' });
      const mockFile = new File([contentBlob], 'mock_project.1pwav', { type: 'audio/wav' });

      // 3. Import and Parse
      const parsed = await parse1pwavFile(mockFile);
      expect(parsed.format.channels).toBe(totalChannels);
      expect(parsed.format.sampleRate).toBe(sampleRate);
      expect(parsed.format.bitsPerSample).toBe(depth);
      expect(parsed.metadata.version).toBe("0.3.0");
      expect(parsed.metadata.tracks.length).toBe(2);
      expect(parsed.metadata.tracks[0].name).toBe('MonoTrack');
      expect(parsed.metadata.tracks[1].name).toBe('StereoTrack');
      expect(parsed.metadata.tempoMap[0].beat).toBe(1);

      // 4. Deinterleave and Verify PCM Data (including applied volumes)
      const trackBuffers = await deinterleave1pwav(mockFile, parsed, () => {});
      expect(trackBuffers.length).toBe(2);
      expect(trackBuffers[0].length).toBe(1); // 1ch
      expect(trackBuffers[1].length).toBe(2); // 2ch
      
      // Verify values:
      // Track 1
      for (let i = 0; i < sampleCount; i++) {
        const precision = depth === 16 ? 4 : 5;
        expect(trackBuffers[0][0][i]).toBeCloseTo(track1Data[i] * 0.8, precision);
      }
      // Track 2 L & R
      for (let i = 0; i < sampleCount; i++) {
        const precision = depth === 16 ? 4 : 5;
        expect(trackBuffers[1][0][i]).toBeCloseTo(track2L[i] * 0.9, precision);
        expect(trackBuffers[1][1][i]).toBeCloseTo(track2R[i] * 0.9, precision);
      }
    });
  });
});

describe('synthesizeSyncClockBuffer unit tests', () => {
  it('should synthesize a dummy click waveform from tempoMap metadata', () => {
    const sampleRate = 44100;
    const totalSamples = 2000;
    const tempoMap = [
      { samplePosition: 100, bpm: 120.0, timeSignature: [4, 4], bar: 1, isDownbeat: true },
      { samplePosition: 1000, bpm: 120.0, timeSignature: [4, 4], bar: 1, isDownbeat: false }
    ];

    const clockData = synthesizeSyncClockBuffer(tempoMap, totalSamples, sampleRate);
    expect(clockData).toBeInstanceOf(Float32Array);
    expect(clockData.length).toBe(totalSamples);

    // Verify onset positions
    // Check near downbeat peak (pos = 100 + 11)
    expect(Math.abs(clockData[111])).toBeGreaterThan(0.5);
    // Check near normal beat peak (pos = 1000 + 11)
    expect(Math.abs(clockData[1011])).toBeGreaterThan(0.2);
    
    // Downbeat amplitude should be higher than normal beat
    expect(Math.abs(clockData[111])).toBeGreaterThan(Math.abs(clockData[1011]));

    // Check baseline silence (far from both onsets, e.g. at pos = 50)
    expect(clockData[50]).toBe(0);
  });
});

describe('Teensy 4.1 / M8 Compatibility Profile Tests', () => {
  it('should generate 512-byte sector aligned WAV header with JUNK chunk when alignSector512 is true', async () => {
    const manifest = {
      version: "0.3.0",
      exportProfile: "teensy",
      sampleRate: 44100,
      totalSamples: 1000,
      isFixedBpm: true,
      fixedBpm: 120.0,
      tempoMap: [
        { samplePosition: 0, bpm: 120.0, timeSignature: [4, 4], bar: 1, beat: 1, isDownbeat: true }
      ],
      tracks: [
        { id: 't1', name: 'Kick', channels: 2, channelIndexStart: 0, colorHex: '#00e5ff', waveformOverview: [] },
        { id: 't2', name: 'Snare', channels: 2, channelIndexStart: 2, colorHex: '#ff007f', waveformOverview: [] }
      ]
    };

    const { headerBuffer, dataOffset } = create1pwavHeader({
      sampleRate: 44100,
      totalChannels: 4,
      totalSamples: 1000,
      bitDepth: 24,
      manifest,
      alignSector512: true
    });

    // 1. Verify exact 512-byte alignment
    expect(dataOffset % 512).toBe(0);
    expect(headerBuffer.byteLength).toBe(dataOffset);

    // 2. Wrap into a File and verify parsing with parse1pwavFile
    const dummyData = new Uint8Array(1000 * 4 * 3); // 4ch * 24bit (3 bytes)
    const fileBlob = new Blob([headerBuffer, dummyData], { type: 'audio/wav' });
    const mockFile = new File([fileBlob], 'test_teensy.1pwav', { type: 'audio/wav' });

    const parsed = await parse1pwavFile(mockFile);
    expect(parsed.format.sampleRate).toBe(44100);
    expect(parsed.format.channels).toBe(4);
    expect(parsed.format.bitsPerSample).toBe(24);
    expect(parsed.metadata.version).toBe("0.3.0");
    expect(parsed.metadata.tracks.length).toBe(2);
    expect(parsed.dataOffset).toBe(dataOffset);
    expect(parsed.dataOffset % 512).toBe(0);
  });

  it('should toggle Teensy profile options in the UI', () => {
    const { container } = render(<App />);
    const profileSelect = container.querySelector('#export-profile') as HTMLSelectElement;
    expect(profileSelect).toBeDefined();
    expect(profileSelect.value).toBe('standard');

    // Initially, Teensy sub-options should not be rendered
    expect(container.querySelector('#opt-align-512')).toBeNull();

    // Switch to Teensy / M8 profile
    fireEvent.change(profileSelect, { target: { value: 'teensy' } });
    expect(profileSelect.value).toBe('teensy');

    // Sub-options should now be visible and checked by default for 512B align
    const alignCheckbox = container.querySelector('#opt-align-512') as HTMLInputElement;
    const overviewCheckbox = container.querySelector('#opt-include-overview') as HTMLInputElement;
    expect(alignCheckbox).toBeDefined();
    expect(alignCheckbox.checked).toBe(true);
    expect(overviewCheckbox).toBeDefined();
    expect(overviewCheckbox.checked).toBe(false);
  });

  it('should return original buffer when sample rate matches in resampleAudioBuffer', async () => {
    const dummyBuffer = {
      sampleRate: 44100,
      numberOfChannels: 1,
      duration: 1.0,
      length: 44100,
      getChannelData: () => new Float32Array(44100)
    } as unknown as AudioBuffer;

    const result = await resampleAudioBuffer(dummyBuffer, 44100);
    expect(result).toBe(dummyBuffer);
  });
});



