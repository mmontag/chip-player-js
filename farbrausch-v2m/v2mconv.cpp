
#include "types.h"
#include "v2mconv.h"
#include "sounddef.h"
#include <string.h>
#include <math.h>
#include <stdio.h>
#include <stdint.h>

#ifdef PRINTDBG
#define printf2 fprintf
#else
#define printf2(str, ...)
#endif

extern const char * const v2mconv_errors[] =
{
    "no error",
    "V2M file contains no patch data! (forgot program changes?)",
    "V2M file was made with unknown synth version!",
};

// nicht drüber nachdenken.
static struct _ssbase
{
    const uint8_t   *patchmap;
    const uint8_t   *globals;
    uint32_t    timediv;
    uint32_t    timediv2;
    uint32_t    maxtime;
    const uint8_t   *gptr;
    uint32_t  gdnum;
    struct _basech
    {
        uint32_t    notenum;
        const uint8_t      *noteptr;
        uint32_t    pcnum;
        const uint8_t      *pcptr;
        uint32_t    pbnum;
        const uint8_t      *pbptr;
        struct _bcctl
        {
            uint32_t       ccnum;
            const uint8_t  *ccptr;
        } ctl[7];
    } chan[16];

    const uint8_t *mididata;
    int midisize;
    int patchsize;
    int globsize;
    int maxp;
    const uint8_t *newpatchmap;

    const uint8_t *speechdata;
    int spsize;
    int spcopy;

} base;


// Portable little-endian unaligned readers/writers
uint32_t readUint(const uint8_t *buf) {
    return (uint32_t)buf[0]
         | ((uint32_t)buf[1] << 8)
         | ((uint32_t)buf[2] << 16)
         | ((uint32_t)buf[3] << 24);
}
uint32_t readUintAt(const uint8_t *buf, int idx) {
    return readUint(buf + idx * sizeof(uint32_t));
}
int readInt(const uint8_t *buf) {
    uint32_t u = readUint(buf);
    int32_t s;
    memcpy(&s, &u, sizeof(s));
    return s;
}
int readIntAt(int *buf, int idx) {
    return readInt(((const uint8_t*)buf) + idx * sizeof(uint32_t));
}

void writeUint(uint8_t *buf, uint32_t value) {
    buf[0] = value & 0xff;
    buf[1] = (value >> 8) & 0xff;
    buf[2] = (value >> 16) & 0xff;
    buf[3] = (value >> 24) & 0xff;
}
void writeInt(uint8_t *buf, int value) {
    uint32_t u;
    int32_t s = value;
    memcpy(&u, &s, sizeof(u));
    writeUint(buf, u);
}
void writeIntAt(uint8_t *buf, int idx, int value) {
    writeInt(buf + idx * sizeof(int32_t), value);
}

static void readfile(const unsigned char *inptr, const int inlen)
{
    const uint8_t *d = inptr;
    memset(&base, 0, sizeof(base));

    base.timediv  = readUint(d);
    base.timediv2 = 10000*base.timediv;
    base.maxtime  = readUint(d + 4);
    base.gdnum    = readUint(d + 8);

    d += 12;
    base.gptr = d;
    d += 10*base.gdnum;
    for (int ch = 0; ch < 16; ch++)
    {
        _ssbase::_basech &c = base.chan[ch];
		c.notenum = readUint(d);
        d += 4;
        if (c.notenum)
        {
            c.noteptr = d;
            d += 5*c.notenum;
			c.pcnum = readUint(d);
            d += 4;
            c.pcptr = d;
            d += 4*c.pcnum;
			c.pbnum = readUint(d);
            d += 4;
            c.pbptr = d;
            d += 5*c.pbnum;
            for (int cn = 0; cn < 7; cn++)
            {
                _ssbase::_basech::_bcctl &cc = c.ctl[cn];
				cc.ccnum = readUint(d);
                d += 4;
                cc.ccptr = d;
                d += 4*cc.ccnum;
            }
        }
    }
    base.midisize = d - inptr;
    base.globsize = readUint(d);

    if (base.globsize < 0 || base.globsize > 131072) return;
    d += 4;
    base.globals = d;
    d += base.globsize;
    base.patchsize = readUint(d);
    if (base.patchsize < 0 || base.patchsize > 1048576) return;
    d += 4;
    base.patchmap = d;
    d += base.patchsize;

    if ((d - inptr) + 4 <= inlen)
    {
        base.spsize = readInt(d);
        d += 4;
        int avail = inlen - (int)(d - inptr);

        // Preserve slightly truncated speech blocks (e.g. missing trailing NUL byte)
        // by clamping the copy length to available input bytes and zero-padding the
        // remainder in ConvertV2M.
        if (base.spsize <= 0 || base.spsize > 8192 || avail < 4)
        {
            base.spsize = 0;
            base.spcopy = 0;
            base.speechdata = 0;
        } else
        {
            base.speechdata = d;
            base.spcopy = (base.spsize <= avail) ? base.spsize : avail;
            d += base.spcopy;
        }
    } else
    {
        base.spsize = 0;
        base.spcopy = 0;
        base.speechdata = 0;
    }

    printf2(stderr, "after read: est %d, is %d\n", inlen, d - inptr);
    printf2(stderr, "midisize: %d, globs: %d, patches: %d\n", base.midisize, base.globsize, base.patchsize);
}

int patchesused[128];

// gives version deltas
int CheckV2MVersion(const unsigned char *inptr, const int inlen)
{
    int i;
    readfile(inptr,inlen);

    if (!base.patchsize)
        return -1;

    // determine highest used patch from progchange commands
    // (midiconv remaps the patches so that they're a
    //  continuous block from 0 to x)
    memset(patchesused, 0, sizeof(patchesused));
    base.maxp = 0;


    for (int ch = 0; ch < 16; ch++)
    {
        unsigned char p = 0;
        unsigned char v = 0;

        //int pcp = 0;
        int pct = 0;
        int pcn = base.chan[ch].pcnum;
        int np = 0;
        int nt = 0;
        int nn = base.chan[ch].notenum;

        int td;
        const uint8_t *ptr;
        for (int pcp = 0; pcp < pcn; pcp++)
        {
            // have there been notes? add last pgm
            ptr = base.chan[ch].pcptr;
            td  = 0x10000*ptr[2*pcn + pcp] + 0x100*ptr[1*pcn + pcp] + ptr[0*pcn + pcp];
            pct += td;
            if (pct > nt)
            {
                patchesused[p] = 1;
                if (p >= base.maxp) base.maxp = p + 1;
            }
            p += ptr[3*pcn + pcp];

            // walk notes until we reach current cmd
            while (np < nn && nt <= pct)
            {
                ptr = base.chan[ch].noteptr;
                td  = 0x10000*ptr[2*nn + np] + 0x100*ptr[1*nn + np] + ptr[0*nn + np];
                v  += ptr[4*nn+np];
                nt += td;
                np++;
            }
        }

        if (np < nn)
        {
            patchesused[p] = 1;
            if (p >= base.maxp) base.maxp = p + 1;
        }

    }
    printf2(stderr, "patches used: %d\n", base.maxp);

    if (!base.maxp)
        return -1;

    // offset table to patches
    int *poffsets = (int *)base.patchmap;

    int matches = 0, best = -1;
    // for each version check...
	
    for (i = 0; i <= v2version; i++)
    {
        // ... if globals size is correct...
        if (base.globsize == v2gsizes[i])
        {
            printf2(stderr, "globsize match: %d [%d]\n",i, v2gsizes[i]);
            // ... and if the size of all patches makes sense
            int p;
            for (p = 0; p < base.maxp - 1; p++)
            {
                int d = (readIntAt(poffsets, p + 1) - readIntAt(poffsets, p)) - (v2vsizes[i] - 3*255);
				
                if (d % 3)  break;

                d /= 3;
                if (d != base.patchmap[readIntAt(poffsets, p) + v2vsizes[i] - 3*255 - 1]) break;
            }

            if (p == base.maxp - 1)
            {
                printf2(stderr, "... ok!\n");
                best = i;
                matches++;
            } else
            {
                printf2(stderr, "no match!\n");
            }
        }
    }

    // if we've got exactly one match, we're quite sure
    int ret = (matches >= 1) ? v2version - best : -2;
    printf2(stderr, "found version delta: %d\n", ret);
	
    return ret;
}

//Klicke den Narren über Dir und das Schauspiel wird beginnen...
/*static int transEnv(int enVal)
{
    float dv = (float)(1.0f - pow(2.0f, -enVal/128.0f*11.0f));
    dv = (float)sqrt(dv); // square root to correct value
    int nEnVal = (int)(-log(1.0f - dv)/log(2.0f)*128.0f/11.0f);
    if (nEnVal < 0)
    {
        printf2(stderr, "!!clamping enval lower bound!\n");
        nEnVal = 0;
    } else if (nEnVal > 127)
    {
        printf2(stderr, "!!clamping enval upper bound!\n");
        nEnVal = 127;
    }
    return nEnVal;
}*/

void ConvertV2M(const unsigned char *inptr, const int inlen, unsigned char **outptr, int *outlen)
{
    int i, p;
    // check version
    int vdelta = CheckV2MVersion(inptr, inlen);
    int sppad = (base.spsize > base.spcopy) ? (base.spsize - base.spcopy) : 0;
    if (!vdelta) // if same, simply clone
    {
        int sp_header_off = base.midisize + 4 + base.globsize + 4 + base.patchsize;
        int min_out = sp_header_off + 4 + base.spsize + 4;
        int outsize = inlen + sppad + 4;
        if (min_out > outsize) outsize = min_out;
        *outptr = new uint8_t[outsize];
        memset(*outptr, 0, outsize);
        *outlen = outsize;
        memcpy(*outptr, inptr, inlen);
        // If readfile() rejected a missing/truncated/corrupt trailing speech field
        // (e.g. stray trailing bytes at EOF), zero the 4-byte spsize header cleanly.
        if (base.spsize == 0)
            writeUint(*outptr + sp_header_off, 0);
        return;
    }
    else if (vdelta < 0) // if invalid...
    {
        *outptr = 0;
        *outlen = 0;
        return;
    }
    vdelta = v2version - vdelta;

    // fake base.maxp
    int maxp2 = readIntAt((int*)base.patchmap, 0)/4;
    if (maxp2 != base.maxp)
    {
        printf2(stderr, "warning: patch count inconsistency: we:%d, they:%d\n", base.maxp, maxp2);
        base.maxp = maxp2;
    }

    // calc new size
    int gdiff = v2gsizes[v2version] - v2gsizes[vdelta];
    int pdiff = v2vsizes[v2version] - v2vsizes[vdelta];
    int newsize = inlen + gdiff + base.maxp*pdiff;
    int exactsize = base.midisize + 4 + v2ngparms + 4 + base.patchsize + base.maxp*pdiff + 4 + base.spsize;
    if (exactsize > newsize) newsize = exactsize;
    printf2(stderr, "old size: %d, new size: %d\n", inlen, newsize);

    // init new v2m
    *outlen = newsize + 4;
    uint8_t *newptr = *outptr = new uint8_t[newsize + 4];
    memset(newptr, 0, newsize + 4);

    // copy midi data
    memcpy(newptr, inptr, base.midisize);

    // new globals length...
    newptr += base.midisize;
    writeInt(newptr, v2ngparms);
	
    printf2(stderr, "glob size: old %d, new %d\n", base.globsize, readInt(newptr));
    newptr += 4;

    // copy/remap globals
    memcpy(newptr, v2initglobs, v2ngparms);
    const uint8_t *oldgptr = base.globals;
    for (i = 0; i < v2ngparms; i++)
    {
        if (v2gparms[i].version <= vdelta)
            newptr[i] = *oldgptr++;
    }
    newptr += v2ngparms;

    // new patch data length
    writeInt(newptr, base.patchsize + base.maxp*pdiff);
    printf2(stderr, "patch size: old %d, new %d\n", base.patchsize, readInt(newptr));
    newptr += 4;

    base.newpatchmap = newptr;

    int *poffsets = (int *)base.patchmap;
    int *noffsets = (int *)newptr;
    //const int ros = v2vsizes[vdelta] - 255*3 - 1;

    uint8_t *nptr2 = newptr;

    // copy patch table...
    // gcc 5.3 seems to vectorize the loop, but
    // the loop is not correct for base.maxp == 10 at least
    // adding volatile to the iterator breaks the auto-vec
    for (volatile int q = 0; q < base.maxp; q++)
    {
        writeIntAt((uint8_t*)noffsets, q, readIntAt(poffsets, q) + (q * pdiff));
    }

    newptr += 4*base.maxp;

    // for each patch...
    for (p = 0; p < base.maxp; p++)
    {
        const uint8_t *src = base.patchmap + readIntAt(poffsets, p);

        const uint8_t *dest_soll = nptr2 + readIntAt(noffsets, p);
        printf2(stderr, "p%d ist:%08x soll:%08x\n", p, newptr, dest_soll);

        // fill patch with default values
        memcpy(newptr, v2initsnd, v2nparms);

        // copy/remap patch data
        for (i = 0; i < v2nparms; i++)
        {
            if (v2parms[i].version <= vdelta)
            {
                *newptr = *src++;	// char based! 
                /*
                if (vdelta < 2 && (i == 33 || i == 36 || i == 39 || i == 42)) // fix envelopes
                    *newptr=transEnv(*newptr); */
            }
            newptr++;
        }

        // copy mod number
        const int modnum = *newptr ++= *src++;
        //        printf2(stderr, "patch %d: %d mods\n",p,modnum);

        // copy/remap modulations
        for (i = 0; i < modnum; i++)
        {
            newptr[0] = src[0];
            newptr[1] = src[1];
            newptr[2] = src[2];
            for (int k = 0; k <= newptr[2]; k++)
                if (v2parms[k].version > vdelta) newptr[2]++;
            newptr += 3;
            src += 3;
        }
    }

    // copy speech (any truncated tail bytes remain zero-initialized)
    writeUint(newptr, base.spsize);

    newptr += 4;
    if (base.spcopy > 0 && base.speechdata)
        memcpy(newptr, base.speechdata, base.spcopy);
    newptr += base.spsize;

    printf2(stderr, "est size: %d, real size: %d\n", newsize, newptr - *outptr);
}

unsigned long GetV2MPatchData(const unsigned char *inptr, const int inlen,
    unsigned char **outptr, const unsigned char **patchmap)
{
    int outlen;
    ConvertV2M(inptr, inlen, outptr, &outlen);

    const uint8_t *pm = base.newpatchmap;
    if (!pm) pm = base.patchmap;

    int *poffsets = (int*)pm;
    for (int i = 0; i < base.maxp; i++)
    {
        patchmap[i] = pm + readIntAt(poffsets, i);
    }
    return base.maxp;
}
