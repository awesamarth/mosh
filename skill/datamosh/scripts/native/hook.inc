// Included only in our private build of FFmpeg 7.1.2 (LGPL-2.1-or-later).
#include "controls.h"
void ff_mpv_reconstruct_mb(MpegEncContext *s, int16_t block[12][64])
{
    const MoshControls *c = s->avctx->opaque;
    int saved[4][2];
    int weight;
    if (!c || s->pict_type != AV_PICTURE_TYPE_P || s->mb_intra ||
        (unsigned)s->mb_x >= c->cols || (unsigned)s->mb_y >= c->rows) {
        mosh_original_mb(s, block);
        return;
    }

    // The mosh encoder emits progressive, non-B MPEG-4 with H.263 quantization.
    // Modify only the local prediction, never the vector predictors of later MBs.
    memcpy(saved, s->mv[0], sizeof(saved));
    for (int i = 0; i < (s->mv_type == MV_TYPE_8X8 ? 4 : 1); i++)
        for (int axis = 0; axis < 2; axis++)
            s->mv[0][i][axis] = av_clip(lrintf(saved[i][axis] * c->scale[axis]), -2048, 2048);

    // MPEG-4 non-matrix inter coefficients are already dequantized at this point.
    weight = c->suppress[s->mb_y * c->cols + s->mb_x];
    if (weight) {
        for (int i = 0; i < 6; i++) {
            if (s->block_last_index[i] < 0) continue;
            for (int k = 0; k < 64; k++) {
                int v = block[i][k] * (255 - weight);
                block[i][k] = (v + (v < 0 ? -127 : 127)) / 255;
            }
        }
    }
    mosh_original_mb(s, block);
    memcpy(s->mv[0], saved, sizeof(saved));
}
