// Private helper for the CLI's own IP-only MPEG-4 streams. No demuxer, seek or reordering.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/intreadwrite.h>
#include "controls.h"

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "mosh-decode: frame %u: %s failed\n", n, #x); return 1; } } while (0)

int main(int argc, char **argv) {
    unsigned n = 0;
    CHECK(argc == 4);
    FILE *in = fopen(argv[1], "rb"), *ctl = fopen(argv[2], "rb"), *out = fopen(argv[3], "wb");
    CHECK(in && ctl && out);
    uint8_t buf[16];
    CHECK(fread(buf, 1, 16, ctl) == 16 && !memcmp(buf, "MSH1", 4));
    unsigned w = AV_RL32(buf+4), h = AV_RL32(buf+8), count = AV_RL32(buf+12);
    CHECK(w && h && w <= 16384 && h <= 16384 && !(w%2 || h%2));
    MoshControls c = {.cols = (w+15)/16, .rows = (h+15)/16};
    size_t cells = c.cols * c.rows;
    c.suppress = malloc(cells);
    const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_MPEG4);
    AVCodecContext *ctx = avcodec_alloc_context3(codec);
    AVPacket *pkt = av_packet_alloc();
    AVFrame *f = av_frame_alloc();
    CHECK(c.suppress && codec && ctx && pkt && f);
    ctx->thread_count = 1;
    ctx->thread_type = 0;
    ctx->opaque = &c;
    CHECK(avcodec_open2(ctx, codec, NULL) >= 0);
    for (; n < count; n++) {
        CHECK(fread(buf, 1, 12, ctl) == 12);
        unsigned size = AV_RL32(buf);
        for (int axis = 0; axis < 2; axis++) {
            uint32_t bits = AV_RL32(buf + 4 + 4*axis);
            memcpy(&c.scale[axis], &bits, 4);
            CHECK(isfinite(c.scale[axis]) && fabsf(c.scale[axis]) <= 256);
        }
        CHECK(fread(c.suppress, 1, cells, ctl) == cells);
        CHECK(size && size < (1U<<30) && av_new_packet(pkt, size) >= 0);
        CHECK(fread(pkt->data, 1, size, in) == size);
        CHECK(avcodec_send_packet(ctx, pkt) >= 0);
        av_packet_unref(pkt);
        CHECK(avcodec_receive_frame(ctx, f) >= 0);
        CHECK(f->width == w && f->height == h && f->format == AV_PIX_FMT_YUV420P);
        for (int plane = 0; plane < 3; plane++) {
            unsigned width = plane ? w/2 : w, height = plane ? h/2 : h;
            for (unsigned y = 0; y < height; y++)
                CHECK(fwrite(f->data[plane] + (ptrdiff_t)y*f->linesize[plane], 1, width, out) == width);
        }
        av_frame_unref(f);
    }
    CHECK(fclose(out) == 0);
    fclose(in); fclose(ctl);
    av_packet_free(&pkt); av_frame_free(&f); avcodec_free_context(&ctx); free(c.suppress);
    return 0;
}
