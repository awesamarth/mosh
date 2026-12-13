// One packet at a time, single-threaded. The decoder never owns the grid.
typedef struct {
    float scale[2];
    unsigned cols, rows;
    unsigned char *suppress;
} MoshControls;
