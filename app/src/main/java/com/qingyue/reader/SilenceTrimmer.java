package com.qingyue.reader;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * 裁剪 Edge TTS 合成音频首尾的固有静音，并输出 PCM16 WAV。
 *
 * Edge 每发一段 SSML 都会返回一段自带约 0.2~0.3 秒首尾静音的 MP3。
 * 逐句播放时这些静音在句间累积，就是「无缝连读已开但仍明显停顿」的根因：
 * seamless 只把下一段播放器 prepare 好接棒，不会修改音频内容本身。
 *
 * 这里在音频落盘为缓存时解码成 PCM，按 10ms 窗口 RMS 找出有效语音边界，
 * 前后各留 20ms 保护后写出 WAV；MediaPlayer 直接播 WAV，上层无需任何改动。
 * 任何解码/格式异常都返回 false，由调用方回退使用原始 MP3，绝不中断朗读。
 */
final class SilenceTrimmer {
    private static final int WINDOW_MS = 10;
    private static final double FLOOR_DB = -45.0;
    private static final double RELATIVE_MARGIN_DB = 32.0;
    private static final int PAD_MS = 20;
    private static final int MIN_KEEP_MS = 200;

    private SilenceTrimmer() { }

    /** 成功写出裁剪后的 WAV 返回 true；失败不做任何保证，调用方须回退原文件 */
    static boolean trimMp3ToWav(File src, File dst) {
        if (src == null || dst == null || !src.exists()) return false;
        MediaExtractor ex = new MediaExtractor();
        MediaCodec codec = null;
        try {
            ex.setDataSource(src.getAbsolutePath());
            int track = -1;
            for (int i = 0; i < ex.getTrackCount(); i++) {
                MediaFormat f = ex.getFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) { track = i; break; }
            }
            if (track < 0) return false;
            ex.selectTrack(track);
            final MediaFormat fmt = ex.getFormat(track);
            final String mime = fmt.getString(MediaFormat.KEY_MIME);
            if (mime == null) return false;

            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(fmt, null, null, 0);
            codec.start();

            ByteBuffer[] inBufs = codec.getInputBuffers();
            ByteBuffer[] outBufs = codec.getOutputBuffers();
            MediaFormat outFmt = null;
            final ByteArrayOutputStream pcm = new ByteArrayOutputStream();
            final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean eos = false;
            final long deadline = System.nanoTime() + 5_000_000_000L;
            while (!eos && System.nanoTime() < deadline) {
                int inIdx = codec.dequeueInputBuffer(100_000L);
                if (inIdx >= 0) {
                    ByteBuffer b = inBufs[inIdx];
                    b.clear();
                    int n = ex.readSampleData(b, 0);
                    if (n < 0) {
                        codec.queueInputBuffer(inIdx, 0, 0, 0L,
                                MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                    } else {
                        codec.queueInputBuffer(inIdx, 0, n, ex.getSampleTime(), 0);
                        ex.advance();
                    }
                }
                int outIdx = codec.dequeueOutputBuffer(info, 100_000L);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    outFmt = codec.getOutputFormat();
                    outBufs = codec.getOutputBuffers();
                    continue;
                }
                if (outIdx == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) {
                    outBufs = codec.getOutputBuffers();
                    continue;
                }
                if (outIdx >= 0) {
                    ByteBuffer b = outBufs[outIdx];
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0
                            && info.size > 0) {
                        b.position(info.offset);
                        b.limit(info.offset + info.size);
                        byte[] chunk = new byte[info.size];
                        b.get(chunk);
                        pcm.write(chunk, 0, chunk.length);
                    }
                    codec.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) eos = true;
                }
            }
            if (!eos || pcm.size() < 4000) return false;

            // 解码后的 PCM 参数要从输出格式取；输入格式是压缩 MP3，通常没有 PCM_ENCODING
            final MediaFormat pcmFmt = outFmt != null ? outFmt : fmt;
            Integer encoding = pcmFmt.getInteger(MediaFormat.KEY_PCM_ENCODING);
            if (encoding != null && encoding != AudioFormat.ENCODING_PCM_16BIT) return false;
            int sampleRate = pcmFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            int channels = pcmFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            if (sampleRate <= 0) sampleRate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            if (channels <= 0) channels = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            if (sampleRate <= 0 || channels <= 0 || channels > 2) return false;

            byte[] raw = pcm.toByteArray();
            int bytesPerFrame = channels * 2;
            int totalFrames = raw.length / bytesPerFrame;
            int windowFrames = Math.max(1, sampleRate * WINDOW_MS / 1000);
            int windows = (totalFrames + windowFrames - 1) / windowFrames;
            double[] db = new double[windows];
            double peak = -140.0;
            for (int w = 0; w < windows; w++) {
                int from = w * windowFrames;
                int to = Math.min(totalFrames, from + windowFrames);
                long sum = 0L;
                for (int f = from; f < to; f++) {
                    int off = f * bytesPerFrame;
                    for (int c = 0; c < channels; c++) {
                        int s = ((raw[off + c * 2 + 1] & 0xff) << 8) | (raw[off + c * 2] & 0xff);
                        sum += (long) (short) s * (long) (short) s;
                    }
                }
                double rms = Math.sqrt((double) sum / ((to - from) * channels)) / 32768.0;
                double val = 20.0 * Math.log10(Math.max(rms, 1e-7));
                db[w] = val;
                if (val > peak) peak = val;
            }
            double thr = Math.max(FLOOR_DB, peak - RELATIVE_MARGIN_DB);
            int first = -1, last = -1;
            for (int w = 0; w < windows; w++) {
                if (db[w] >= thr) { if (first < 0) first = w; last = w; }
            }
            if (first < 0) return false;
            int padFrames = sampleRate * PAD_MS / 1000;
            int startFrame = Math.max(0, first * windowFrames - padFrames);
            int endFrame = Math.min(totalFrames, (last + 1) * windowFrames + padFrames);
            if (endFrame - startFrame < sampleRate * MIN_KEEP_MS / 1000) return false;
            if (startFrame == 0 && endFrame == totalFrames) return false;

            byte[] out = new byte[(endFrame - startFrame) * bytesPerFrame];
            System.arraycopy(raw, startFrame * bytesPerFrame, out, 0, out.length);
            return writeWav(dst, out, sampleRate, channels);
        } catch (Throwable t) {
            return false;
        } finally {
            try { if (codec != null) { codec.stop(); codec.release(); } } catch (Throwable ignore) { }
            try { ex.release(); } catch (Throwable ignore) { }
        }
    }

    private static boolean writeWav(File dst, byte[] pcm, int sampleRate, int channels) {
        int byteRate = sampleRate * channels * 2;
        try {
            ByteBuffer h = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
            h.put("RIFF".getBytes("US-ASCII"));
            h.putInt(36 + pcm.length);
            h.put("WAVE".getBytes("US-ASCII"));
            h.put("fmt ".getBytes("US-ASCII"));
            h.putInt(16);
            h.putShort((short) 1);
            h.putShort((short) channels);
            h.putInt(sampleRate);
            h.putInt(byteRate);
            h.putShort((short) (channels * 2));
            h.putShort((short) 16);
            h.put("data".getBytes("US-ASCII"));
            h.putInt(pcm.length);
            try (FileOutputStream out = new FileOutputStream(dst)) {
                out.write(h.array());
                out.write(pcm);
            }
            return true;
        } catch (Throwable t) {
            return false;
        }
    }
}
