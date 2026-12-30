#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../dist/nanocode.h"

int main(void) {
    assert(blood_thread_enter() == 0);

    const char *cfg = "{\"provider\":\"Anthropic\",\"model\":\"claude-opus-4-6\"}";
    uint64_t h = nc_open((const uint8_t *)cfg, strlen(cfg));
    assert(h != 0);

    const char *cmd = "{\"kind\":\"prompt\",\"id\":\"c1\",\"text\":\"hello from C\",\"now_ms\":1000}";
    uint8_t out[65536];
    uint64_t needed = 0;
    assert(nc_command(h, (const uint8_t *)cmd, strlen(cmd), out, 1, &needed) == -1);
    assert(needed > 1 && needed < sizeof(out));
    assert(nc_command(h, (const uint8_t *)cmd, strlen(cmd), out, sizeof(out), &needed) == 0);
    out[needed < sizeof(out) ? needed : sizeof(out) - 1] = 0;
    assert(strstr((const char *)out, "\"kind\":\"http\"") != NULL);
    assert(strstr((const char *)out, "\"kind\":\"persist\"") == NULL);

    uint8_t snap[65536];
    uint64_t snap_len = 0;
    assert(nc_snapshot(h, snap, sizeof(snap), &snap_len) == 0 && snap_len > 0);
    assert(nc_close(h) == 0);

    uint64_t rlen = 0;
    assert(nc_resume_inspect(snap, snap_len, out, sizeof(out), &rlen) == 0);
    out[rlen < sizeof(out) ? rlen : sizeof(out) - 1] = 0;
    assert(strstr((const char *)out, "\"turn_gate\":\"Pending\"") != NULL);

    uint64_t h2 = nc_restore(snap, snap_len);
    assert(h2 != 0);
    const char *completion = "{\"kind\":\"http\",\"op_id\":1,\"status\":200,\"now_ms\":1001,"
        "\"body\":\"{\\\"content\\\":[{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"ok\\\"}],\\\"stop_reason\\\":\\\"end_turn\\\"}\"}";
    uint64_t batch = 0, retry = 0;
    assert(nc_complete(h2, (const uint8_t *)completion, strlen(completion), out, 1, &batch) == -1);
    assert(batch > 2 && batch < sizeof(out));
    assert(nc_poll(h2, out, batch - 1, &retry) == -1 && retry == batch);
    assert(nc_poll(h2, out, batch, &retry) == 0 && retry == batch);
    out[batch] = 0;
    assert(strstr((const char *)out, "\"kind\":\"persist\"") != NULL);
    assert(strstr((const char *)out, "\"kind\":\"done\"") != NULL);
    assert(nc_poll(h2, out, sizeof(out), &retry) == 0 && retry == 2 && !memcmp(out, "[]", 2));
    assert(nc_close(h2) == 0);

    const char *bcmd = "{\"kind\":\"post\",\"id\":\"t1\",\"title\":\"ship\",\"label\":\"core\"}";
    uint64_t blen = 0;
    assert(nc_board(NULL, 0, (const uint8_t *)bcmd, strlen(bcmd), out, sizeof(out), &blen) == 0 && blen > 8);

    const char *vcmd = "{\"kind\":\"write\",\"path\":\"a/hello.txt\",\"content\":\"blood-vfs\"}";
    uint64_t vlen = 0;
    assert(nc_vfs(NULL, 0, (const uint8_t *)vcmd, strlen(vcmd), out, sizeof(out), &vlen) == 0 && vlen > 8);

    blood_thread_leave();
    printf("C staticlib smoke PASSED (ops=%lluB, checkpoint=%lluB, resume=%lluB, board=%lluB, vfs=%lluB)\n",
           (unsigned long long)needed, (unsigned long long)snap_len,
           (unsigned long long)rlen, (unsigned long long)blen, (unsigned long long)vlen);
    return 0;
}
