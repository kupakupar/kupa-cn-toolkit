(() => {
  'use strict';

  try {
    if (window.__kupadeskDesktopMounted) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__kupadeskDesktopMounted = true;

    const TOPBAR_HOST_ATTR = 'data-kupadesk-topbar';
    const THEME_PROBE_ATTR = 'data-kd-theme-probe';
    const TOAST_HOST_ID = 'kupadesk-toast-host';
    const FLOAT_HOST_ID = 'kupadesk-float-host';
    const FLOAT_STORAGE_KEY = 'kd_float_win_v1';
    const WS_ENDPOINT_RE = /\/connect-websocket(?:\?|$)/i;
    const LS_ANY_HTTP_RE = /\/exa\.language_server_pb\.LanguageServerService\/([A-Za-z0-9_]+)(?:\?|$)/i;
    const TRUSTED_LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
    const lsRpcEnv = {
      origin: '',
      csrfToken: '',
      tokensByOrigin: new Map(),
      useGrpcWeb: false,
      lastModel: '',
      origFetch: null,
      modelCatalog: null,
      catalogFetchedAt: 0,
      catalogPending: null,
    };

    const topbarInstances = new Map(); // toolbar -> { host, root }
    let fallbackTopbarHost = null;
    let fallbackTopbarRoot = null;
    let lastComposerRef = null;
    let stateData = null;
    let stateLoadedOnce = false;
    let stateEtag = '';
    let pluginDisabled = false;
    let toastTimer = null;
    let syncScheduled = false;
    let pollInFlight = false;
    let lastFetchAt = 0;
    let toastHost = null;
    let toastRoot = null;
    let currentTheme = 'dark';

    function loadFloatGeo() {
      const def = { width: 404, height: 580, left: null, top: null, dock: 'right', pinned: true };
      try {
        const raw = window.localStorage?.getItem(FLOAT_STORAGE_KEY);
        if (!raw) return def;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return def;
        return {
          width: Number.isFinite(Number(parsed.width)) ? Number(parsed.width) : def.width,
          height: Number.isFinite(Number(parsed.height)) ? Number(parsed.height) : def.height,
          left: Number.isFinite(Number(parsed.left)) ? Number(parsed.left) : null,
          top: Number.isFinite(Number(parsed.top)) ? Number(parsed.top) : null,
          dock: ['right', 'left', 'float'].includes(parsed.dock) ? parsed.dock : 'right',
          pinned: parsed.pinned !== false,
        };
      } catch (_e) {
        return def;
      }
    }

    function saveFloatGeo() {
      try {
        window.localStorage?.setItem(FLOAT_STORAGE_KEY, JSON.stringify(floatGeo));
      } catch (_e) {}
    }

    let floatOpen = false;
    let floatDesiredOpen = false;
    let floatHost = null;
    let floatRoot = null;
    let floatPanelCtrl = null;
    let floatWindowCleanup = null;
    let floatAssetsCache = null;
    let floatAssetsPromise = null;
    let floatOpeningPromise = null;
    let floatLastAnchor = null;
    let floatCloseTimer = null;
    let floatSnapTimer = null;
    let floatGeo = loadFloatGeo();
    let themeProbeEl = null;
    let lastThemeDetectAt = 0;
    const prefersReducedMotion = () =>
      Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    function isTopbarWidgetEnabled() {
      if (pluginDisabled) return false;
      if (window.__kupaFeatures && typeof window.__kupaFeatures.topbarWidget === 'boolean') {
        return window.__kupaFeatures.topbarWidget;
      }
      if (stateData?.cnToolkit?.state?.enableTopbarWidget === false) return false;
      return true;
    }

    const FALLBACK_LOGO_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAQAElEQVR4nHV9a7Cl2VnWs76997n2dWZ6uifMZEyQXJxkJncSJALRxCKGFEWJWAaigJRVwg+livIX3pAflGWkSvihWCiRaBCiMUDAwBgFDZqLEwYMZJKQZKZnpqdn+t6nz2Xv/S3rvTzvetfXnZPsOWfv3vvb61vv7Xmvq7z1l1YoA+KnDAVlqCjyZABqgf1dgFqB2QAMfH/Rt2BWMAwzDMOAsRSMAyrmpejnin4Yx+qIM7Xi3DjWc2PF2XEs8vyuWnB6PeLEeo3dcY2dccRmlUfV31vrEQv5jREYK7brGoOsA1X/J+8pVf5tDZS1vg55rzzkufybPq9A4evV1l3kNbuWXlyvyxuV/8u/6//kt+xJAdb8Gxhtb+oM5TC2Se6/Yr/UKvtyUIBlrTgYir7nEPKo9VYB9mYjrpeKK8OAywCeR8VzZcQFjLhQCp4vI27KOgdZbwFmtjb5c5jp1xf5Lt2QQeiGqu9TmgidCjCfGb3s83zY/cm9C530j6qUsl3VDfHX5YdMoIQnN5RahgGzoWKNgtEfsgH3zkp5dSn19ah4uAIvA8r9FbinAgvlCL9+rRXrdcHaCTjK79GIJpu/Hou+h8QQ4ulTJ6j8JgHj99gTXT/j79Pf8tCbciaW9zk36w7odXyN/jZlFGHomt8Z15KnW058MtV2kWvwh0zm+2hMZQyl7+KahID2uSVGvFCA86XiiQI8Xio+A+APUMvFUm3Vut1FaF3WQ9VVUyCNyYeCoTSm0N+6J34vwgAUZtloJXQQx2/WVmw3N/CG62woWAFY2RXx2lLKO4cBbx8KXgPUk3mXVUKdiGO1P+U/+hgr1iuUWos9t/epVOua5G8SxhmEEp6ZwQheMK6Fc2xDyUhCDL3IyIvxnuHESdSmFuBm6R7I59qmKDP4nmWWIIPEfeteGiv4v9vfclP2maqMoJpGP1aqSHgtiwG4byi4rwBvnAHv8XVfG4DPFuC3SsVHC+pjBWXl15wPBWtR2gNp5RdO3x/CQvacx0LTT0h+UpPCAEPFHAXyhSsUnCoF7yko7x2G+ibltFCXqkhGvb2KMgpjk+Dy91ixWhWsVUWXjkHygwSx97hmSlpBmSCrfSe+MYVxst2sv9/Ipv8XRiq879iQpp2G7vP2ujCpCkxczpgiybpf07/Hngu/tKeuYXRNiSjx+bEj2KgEdeUA4GQBvmVA/ZYC/JNS8MlS6vsLygeGUq66tM/LgNUsVL8tQE2Fawgzf7b2uX2/LMdsIDV0rwZ04aKdVrOCXRT8aAF+uABn5UtEHQylrosakiIQQO5DNFEIGKVV6LheFazWxdS9qH59T3GpriblIs3UAk5UU+1qr1yFNHXPjWyM4zeSTYXco36GEo2QX6dl4JogfiZOMoskun7WGSiUntobf3+5ndHIbMYE/jsYp63V5Ng2UN7lqlygh0j5rBS8aSYP4MeHgp8dCt43DNgbZpgJHpsVUSf2ObH9w2haTc2Dq9b56LaKJkv3hfrI/hbMsEapa5Ty3Sj4pwPwoLP2WtZk91nkO5o0+D2FsFZg6baexDdCu2lwlUoMQCmlhqiUdkp3qPfGFI2gaQ00EUntZWrU9Gonyb0gf80f/nPD0XZF3RRqDkq0vMb1++aGhskMIgQTUOeMqxJM6RXA7UwzFNSZgM5Szw4F/7gM+MFS8GNlwC8b8xVRBOtBbb5JpTD+oGrYvmcum242jTiWC9Q3iIkQWy8W5edQ8QPO4etSZY2KBRqoUYvWuEkJqoQsWI3Ael0V2HVgTx5CwwAHtO8uraJX0nszuAt0T7WVJTZphFCz/rdqG4O7yMzSaCj/ZptGohhZ0yeyNtC3mY4OCQ5EGWaxEZmYpG11MB3BWjCM//sQzxuDzUTdDqoJ5N/Ww4AHh4L/OKD+fAF+aKgqoPNS64qSbziomcY51Z/egm+Mf/lcbH2pOI2C3xwK3iROkEl8ES8DouvFLqjOD5EzJgibr4QHlkJ8IWa280pos+lBXEo9GUAYwyWf0qyLT5I9VfWZ6OVO/0bpRKdu/Q4SZTI2MMenaYgG3DpgRbUfGEU1aZJw35zmDWTGyMxohDJJtUXrfruJUkw22HPVv+KRDaizQXBD+YEBeGio+Pah4koZhQnQMQHxjvyDbbz6kaGGZkF84PdKxcv1AgVzRcZ0C8Uucc10p9yWjuLiVVH3YvOr/qZ9Dg/A3YFOwuX1tb9Ws9oXkJc2egISA4xl5kguHzVNACwSGbwmQZ9fKxHEXONmYjLLtBhB24fezveMIr+UEHkdTmyuxXx/uopuAhKa599KB9HNgsPsb3ULC+pqVss3DlVp9xaJNZTRTHmRvRKhEk0gXkDgPNk0N+a21fr7YwBeruEP8QBI/ODQ9rwDe0L8Ear2hfBiAhQAOpPcZgI8BpBtfwRzspQ3Pzu4zTwCs2+hjsMtpGJtRGpWrncJg6yUZgLJiYRSmLPaDi2q4Gqi+gNd5u+iN9LUeTMBTTuQCSL8QhdU8ZdhNCW+B+fCNKCoxBej3ceGijcVJb5Ea2plPEQE0Iga+6u8LsBxjVp+oRa8oZS60ve5byc/8gZZiHoOQjhfnUm1ATkhvBHfNcIkyMPfyhzm73daIAiYpGVKK0rq1G3M/jyvnTfZGNavKL8S89hLwSbusvF1Zxoi/w7/JNXdeQaupif30iKMdh+Kyhms4TVV7RP9u/pX/95NgKpqYz5x9yRSqIEgY1ZjghFvGCp+oVS8F2u5TDUt4HumcYAkJ3PUKpzzV1Hr96nKELWfQUn2rRNRmp8vLp4Gd4LoBHed1AcjNHXfQFq7ZiJF/5OlN5iFatpYVTZtyjqGDxwIoYFICVZ0bho1hKvnHEzhmkyVN+LnWEJcZ/waLmR2OTrvxQnqxDTpd63gfj1Du8YMGnJ2P9+ZQMPgohXLfBixxojvqyM+Wmv9YKlFgT2Vo5oAV+XyPwnw7NYR75NgszOZ37i7XhKZyBuabkAlX0Ffwco1gQA4aoCprVcu1H938NjF5huK5xdRzYfGykxwB7SfNzbjBgGeFpFBu7fYAg3H9eBsKrUZAMZ1U2i30yROvMwUjuYzUugCQ+FK+vUYT5g8lAnEFKi5aFhG3L6hmdDB9/x9qOVXUbGnS/WopEi8Xk1yF0AVBvh7peI+lX4P5hiDuNoQoopqEkbwjaPZE7tvD0H8wLhSk9Op9yztGrVTBjDiB8EnCPuO6v1OxGbQocMADLL0WsZuv8Y/0z8PxsrawYEZCZSlOwhJEEdJT9rBNKd/VqSXrl3SrLTzpp34mWbnTfoT+o/3O0AUpuY9qOdkz/VyEsepuK+M+HsV+PuWpzIt4BhAdZz4+3cV4Eec1jPlDZd63lwEdgRF+nONwEYCxwM9gv6duCRi9uU7hO+brRm9pLT1dyYoVXjSDl0EMGf9MsGzDY4sn912MzMeCU3E52eDgJkJQvqTecj/lkFjJjjD6q7iFcyF2rf3qUp32y5MYM89tMvvyUzFgFFyl6uYAK6tYuaC9yMAfhrAZVdyde63pdJfCt47FJy2pKdGD20vxgY+strXsO7YbL8+d8LT9mvM3f8OPz+Bw2Y7E9FU6kwa83vsZj3glJjKbH+T/mCabC+mWmWq3mtY8Ga303uaqu9VPwEetUR8ZuLqdWYgcVPHJB4BVNvvxNZQLmP6ifDCQEIg1UBB+PS3B3tUdm2vRU6Ftu8twE+rdq9YzT0OvfILf78vyEwPb9Q9AEpLSH348k5bl2IS9zYXL6VxMw6QzzVr2FRxZ8OdxmotJ1JKl65pjJYwUnBHGZ+YjJq+I4iWmC387dAohlWM0M1Pj71KzNAxAK8ToLVa3QVdOXf1holtZ1Yv0rni8jH+wu8QgmuuxOPpnjjjXujt23sJL75fGUCSegICXeNIaPcNRfL3prGH20BLMrGUfKp9Bn5ECzB6J8GZYAhR7fFeeZE2n1IraSRbHYFPkO02YvuGu2bJNQHBYKRucs2IzsPkBEZA72pMNE6vypt7l12UjO7jc1lNZ5DnSfyMDSJXT7ufmSF5ARYXIGW9IkX2kqY0IqXNtMUyI4eAh0utQutPy+XFV2TO4l2++LWChFQboBLpnLGeqv6OCZizt3i//s1MXkh+A3xU3SEhfnMJ7Id6TALWdEWXxxYmSoQP5m0S0ex2Quy4g1p3KYuI4FSV21tvy/JlhsoE5hsjhBsETlU8rhFC66TvYkVQaBYH0JYCv0PALK0lF59IvYBamaq0dgYQmtoNvD3UPyVFkb5dZlxlX7+ZgJzm5efo/+c4fOcBJApnlS43GSSl1FH1NzDvQM4WHUTwP1i91LNGShZxU1KipSRJD+JEvH6iyuU/arM8w5avkb8zh2v5ebXvtOUmZdnG58qd27yDCGu7nVfCmzbNgJgSH8wTlUeaAZQlyH/eXmr9hyhYixcge3YOwCO+SQyaRZSPat/MjPj3VsaljEiiJ3SuuGDt2T0WfdwpNZtVcCI+N488pe+VTWLUMSFz/Zzb+cABmnZtqD4zQGI7tPTs7SHmRtzGTqa6nUumDJIXHDcxZSJboEbwLK+rYVyqfEp6qP8UQm51DFT3Vj8xjZfcbn6cCeza4kHKzyOllHOl1AsMBT9SgF3FXi2nYrcutp4mR++btt1TvbThHgiyQg4r4mAOgCoqa2wH+43AZAT+DBPJo5ZIIqYegTKnbUaqvLEaxw4tppAtv6w2HJIjfGHyvFQmrzp/R7feLP107yb/XkmMVGJHhggmcirGc9Yxuro3N9iLZ8i8vMOJ5zP1GhxPCLV2iwg8cIGh4Nf7h0b1GR3xSu6gJ35vBoTADrma5JP4XvShiNK1hVMmEdnVdqJHqM0k6VrJShWtnOYEF0QuYWcpkxET5WqSGos2droZDezV3hVMtt+I31dFdwTvglZmEqg6c8o223ON50sSXwicYvrOzwEIW7GoJ7m07K1JfI6FZKbLy4xQsuQZ+N32b0pjp/l/FQwgLz8cN5ySK6ruhQl8O1SyyRDT4o+o7DXQJYUc3GTm4H2rYpMajJbLNEroe73UTKoj5XuXsgjelKvgbFKk/Hlj8BhEgP4efDGPQQ+kdBiAZqHZTGPChEJdswSwU62TpDXuyDECY+lE+lo61zJ3ca/OtvHdLjQi6eLmRTk7Az5TN9MzeNmDsFqNZsIaY8R3PyyfmSs1S32Z32cq3pQ6b4khOgM6IVmbqc9dbPtQLwnTPIcIvbqbE1KfJN42zBMdA7CYGwMeoOAldwGvOgN83XHg5JYUMZgWOFoBV/eAJ5+veOIZ4NnLFQspWphZTkK/PgBny+nnzUCg/abeAx90QIUAK6l2IaQwTo4W5mif+/Cq5sPVM+nPXkBL+ZrJbP0NCtGD+MGk9DBcdRpgdeJPq4o87ps0klX3l/Iy2W9hgBMYcL8DvhIRPCW8mQAFetSHjNA58fl+VuuK+g+gkkxwvROy73BAc4c2FsBBrfj6u4Dvf6TgGx8oOLnh9p4M6b8l8yiMcbrzVwAAEABJREFUcG2v4P98vuBXPlFx5UbFYmZlaKHp05qm9r5MzEBTS82fnNrp5hVMAJdrGt1kF7fWeNOuZ/Lg4JL0lojrumlTk8ZWCMP1tLUnLyETPxedTMrCw7rWej8qTggGuLeOuCvbeW4yff4Wrmf3TMrwuRlgbF+DEmq/qIJDKfpCLOgjKp9uXzDFrGC2qNivwJ97ccE/+taCuzcqjjziJZc+kK6J0YgujwN9VBxU4PWvBl75QME/+xXgmUuGsJfcNyZuWnw8fro4BG4nVucyxod6pmkRvMQoCehlTXIbOOT6cuHr+g7JLgIlMo7/zbWR+IqZaGa+hpvqeZ97JR1831gx8yqsEN7w87MHlev5UpmVPbGoFG1zj5f6gH8oBt9cSTZpZcsMOELBa85V/OTbCrbmllXcktTVIFoBOFxW3Doy4ov0rzToZD0GT1wATp+o+DvfNeAn3r/G9Vt9/kJRONVhuH0lsehEsun6ZbXf29EUaPHavyZi3mbXNN8UR8aiqOJD8jJQdbDbSTmrjZraj4TRNHCV8yht7QJlhE/um69HnNPavdHdZoJN2vvpqlPkj5xLUEWmaEEb2xxKuRI7wVVemzFv0Qqbc+DvvnnA9rxivrbWJZH662vg+kHF3kHFwVKKTM3OKzD1vTs2Ay5cBh68d8S731Lwr3+jYmfhJmwiiM2G1k56rP6uaS767sEcaSuCCAwQ0fWjRvMLdwi/I2wjtgI8Ac50uyi9ae32uB3Q8fpaFzhlAj7P2UOq5oJzc2vUVMJJ7MYDS+brh+T6XauJSPX8wRCUfLonacUh7b6IHMjJ15bF76+Bt72k4GX3VByJ5A/AvhB/BVy5NeLGAbDvxNesI6uMlGEtj3D3DHjhSsXrHhrw4k9VPHtJ69cNUXPjJ9U5pSMsXYg+1p+jcpiofN6PlUoTFNqXGfOnQpEkmQFQIl5S71CvQIQwYeC8jvRv1giSklSJYdP6LWpecXa+XuMMY/q6BpZwEaClSKCuK5VftRatVmveNjHZrQ75tw0K0xIcXfBnH9CCRC1UuFULbo4m+TcPgX2x+15rGMRX17SR8Pii4Lh0Z24BL7+/4CvPVhzbpMvamHEaMi1d2VsyWc4PXWEHwR6lWwo01IylCh7aYEfiHfEzMam+AunnoJnv8ZSS6SV1/7TIhJohEX8S92CwSGMdFhs4IybgbiFuIGaXpviulPINIErtkDttmWBxLRKCJAtyqaC6bX+17xHts7uoeOB0UanfkHxlBW6pza84XLnaTwyQawCYvt0EcPeiYG+suP9eV800Tb5Wbq7+JEmXnyY5LYNHF0pfjyieN9TI5msfnolic2XdJPj6zK+nqp+YgqQRcig3C5DBLP+7LTcBtOa1hMnN189ahxlA4O75uuKUBnAY1g3VbRdkTED75/mddyjTCu7TeLk3h2QgxO11U2Gf8buUy48Fu3ORVuDQtdDRquLWEk586ypiGlpLzaLXreXpN9bWySJMcvcJq3pom9xX4pZgggYQ6alEMiij/S6E6wRWBigY5gJizS+zXnm7X1HH4mot5GusnzqQdnMpWRXEJJWHoOkj811pTaHNWAuTk2UTEJijkvGacdop0QAnXO3n7Kb+MOETPfp34Lwoo/IycXIvzVi4eH6jVMVWgcM0rTGMDCuQXKW4efL8cC3ErzjSYlOvNg4maOFSgh7pdN2qBceGgj1UjQzmvHi3ObHRJWIQQeC0ky2c7C+qlHuUTwg/q+q6zhaisQp2toF77waOH3MAe1Bw/UbF9esWgZnPgXoYKZeW2AkwyRxA8ijYtsKoq2fwGItRoUphZYav6ekQ4PL+3emSnxPzca1JILPtoZ+tmNOSPKYFQhnlSprognH77ysIdK93YG/OJkyZxWPUXKhek70Cvi/STGrEl4d3GklrueQZsq2UDlavcd/yKSYbqcOIeIVuH31n/nT9247sbf3yQ6a27B3j+Krm58DGpvXLb29UfOvrBrzq5cDxE8DGQhhQijUqDm4VnH8a+L+fqzj/lEXmBOcQU4kn00lXIma2VKpVGh/2zn3sf98A0/adLeLNa5Gk0HwcsZ2DO1mdxCISpusSbGEr7QX77fY+1Jv9NwAj/eJYNB30VkJOlbgOJhCtUAwAeluTmIzIf/tahAGE8BpTSEAr6gZjK5p9HvzDFr2bFIrEZrpp841T4kvuYVP654BXPFjwF7+tYDhtAaoLB8D8oGJnZp7MzhbwyCsKHvn6gv/92IhPfNIWLQEuMVXi/lkklia0Ac8JVGp77lLD2zKz4syZNJ3tg9cPClO7oLsG2BYG2AytnC6ICRhspOSCMtJPvJbz+uSqzDDhLbTuF1Vqnt1j0kbQbWsxKwoAhQHYYMqG0blzdvWbWjgzSW18uC5khP4P/TF0nzwV91f7LJ3PTfIcvmzyYsPapl/+YuBdfwk65Oe55w233CNmYKdgd7Ngd2amaXkELMaKd7xxwKmtER//nRFziWBKQEt6vD2gpd8ZTOfMmlR5eClJe94Jq8iezO5UUWTPdYgDCjbNbE5Ve9idBPzIbgGa/YpspXbQ0hGfXBrdMa2ryG6s1xbhVTQuUxqKCVimXkPpOpL3Kjf7DRLExViXLl3bo+LJInGbiWod0rGruYhTEL7w390ngXe+fcATeyOevi5mADi7W3BqFzixXXBqDhx3ALheAKujguUB8KZXzXD98hqPfWaNsjFgXwZmdBkegtUWu+BP7k9gBNAKRbPbyYeYRja6Mi3s17CvkWBrMQYIGvQFeLFnOSbEih1m+KIci75fdidS/166k/BXI+zqRQ6BUu2zmvDxohR1AUVilAFYuGDEUNygXUu2YA1jZ5+/C9tmUteu6icYI/VCBCP4qA2x/UvJV7xxwNXZiK8+J+OvCuYLYCYgzzXJWjOq9iPlX/Mt65TGDeAtD8/x7FeXuHhh1DD36LZRV6fLaZlWDTYRbymPONNmryVV/rBugpFHLTeLcHLX9bQ1r0VGsmXHOJddRyC3BRJirxzEeaNot4VRmZuCQ5nLXJk018o/TRXIPfDAlBQtEv2LKdBIJEOoLFRNFVLyurSm5e+Vz8yC6ShhtWXZEmrq0HgyBYTPwn9nTgEvfrDisUtVn29IZ4W6rsDRTMLVBToXbm4aQIgj2mzYBMYbFbu7A1720gFXL6yxMZNqTbmOgVsjfJ+4ygmryAewhS3XEaSQc5Sbe4Mp+Vq6yJ353QQk4BfuWuaJ7GRGf1wqoKAqvwNIbAAwzd8LIJZUbHa/eAl/r3UbWVGI4IHowfc5QoyirqUOwLlKBC3a0m5bkz0pSZvFWnw2or7EZhjunPRLzo25Hrx/wHqz4kCAqxatAEdLGQgIHMqjWA5DQOlCwKBfz/R1BfaA+84M2N5Y4mg5w5FCFve8Mj+mCubO5nc8OyWwaRzOAWrxDccOBJmDaIAqcw69hy9o1vL+zR71BY5NTdEfMzBm0cykRahJtH6PgMazZyl8SrUVtHLKWcWxSL83m0ZziXF8LlnTRJprApnOSFfRzFAGWJnopQGFVKalTbAM6eZUnBCwFtx1GjoFcmuz4OZ+xXopnopkM6Ho/mBdNbexWBkDSGWTzuST9YjKOBpxfLdidxPY27PLWiadMYLwqRphQ623MnfDPfacgyDFfFpMygY8aTmdX40M4kpcLFZRDUAlnupCw5YTYEXgwYMo4QhEYaJLHHFABpYJYQYXqyRPEu2U2LSErgyd9X6MnzNzqeOzrMVJtQbJ7ffWOSO5/AytSiKYos+99lyjVUCWut7dBrY3gWFfahItdS145WAsGs0UJtiS1PUMWPrMHV2AFimMVsY2syZMIZQQzLaJ6jipdS/z6nL/HBuTmCOnhLUeUAdG9uYjvDPFAAmgdX5+UpXyEXMf6Sp19HLQlXfY38cCxqR+6XaFRunq1hKSyGNkVMpbUIr9hgSN9qdUtFKF22ADgtNQ8+mHJgxTAmebn+y+PhQA2n7sHAO2FgV37wLP3ahYHVkNn7bI16pRzOW8KPFFKyxlrq3WBLpwLEYFhHVpdXgkZO6vMJzlbWCuSQPNc2yMz2hqdr8VgIbGiEffqi77OZepnyHsQfOo4vT9m0QkMiSYgLss9awOanuZWpuCg9y9YiCC95/qD82W2+bKpDFV/153YIS3lhdJlsjdaCldSDUXxCIKWq8k+SnGH02wSnTPZYjtFxUuaG4GnNyu+IYHB+wfVdy7Czy7XbAnAR0x+t4Kt5RqJPEWpFDVYxq60xJ12a76++YzIw6l/IkM6cMYI6OeyBBSPVFKWerlob1+ybqZJmjFIyGMVpE1Ew2wiMifR5haoie5bRZ7vG14Qqhs/7fMwZnOrVCxl/xc5GjzdVrYMyaIOTCyNjRjBJWWKPOz6mUlvmy4iwOrmJsf6yYsERksosijV9yxptTLYz6vWGxaNPLtbx6wOFFxcFRxcmPQotXzMghLMMp+xSgqXryFQwOm6p7K9y2AchyoGxKznuG5p5c4XNrQTPZOcG/o4XRjaTrXz6eIechdTIiYmOguIiYg8bPWbZVlizABSX+H1GoJtLfu5okWoQWicqXV3+di0A61RptS5mR7I1VVxB1Ci7RAEtvPNL6vuQqvNmJjqc9UJXhrGEK+c+j67jqpL3x4GneWUrxKfNmlgpnE/Cvw7m8a8OpXARcP7f2HRxWvPFEwLAue98ilEmHpoWUZ1CB7IAP5doHxuBR+Ftzcqzj/5TWWdYblkY/NVUZPAy8pwb7/VuufysBsqoe/nsrCaSISAzGAFAUsvkGcD9A2K/ng4S7QLtIgZJ8xAz3/natt9HkCdPb9jCJmn7VF71hynnMT7DpiebqOOnPVUjuWT0xA85WYN2b25ezbwN+e5ZNcwtzL0zd0Hry+/j3fUvDQQ8BTN0f12SVTudoE7tkoeNVdBV8qwHUpZ78FDIfA5lg0DLxYAJs7QDkhw+Oldq3gsx87wqXLAw6OZljK3GQPBYc2jWWyabS5382+m603z7JF+qJKKNEta+5sBiQX0AxOaP1s/9sHlCyTwQ5RD+jvbu6i+2PBgc2dJChjhy8Zg2HcOm02IQbw5pAYF+91qBmoUQtYPN83Tl2FtCFazOHXYpfOLBFfkLkg9I2iET8Bet/zFwacfaDiqRujVibdPLRBWKIWnpuPeNFWwSvvGnBpu2r6d7kHlGXV9LRca7kBLNYV89MDHvvUET7/uYq9ozkODgcsOTqXe5/gFuMVremjDX4WX980wGQkfOqIygA4a2PS2zuDSGAGIRqRKPEReAiE2jd7Nk5LY9WT2xKJH8YBfLQGNY1Kf2IudeUc5HFaOGvl8nuCX8XYyYhEc4SVyJT4fMBF2PlUvVNcA1DtC9iThyD5R15S8J1/vmC1PeLJqzbw8kBsu0B7dT9Nqg8F3MmJFmrnC5aLivVhwbZUKc2Bra2CgyPgk4+u8MTjIw6PZri1X3B0JJ3XwtwJB9Tbs34E0ez4MWWnUyHtb44sSroAABAASURBVPnNuEBS+53UU/ORVgJsmYvPSVACOqqE1ovPFGzSFkmtx2zdcAPsV/Y9gwO9yIApyjGBwFx/mEfJmLJplTyhwp1wzIpIPCBX4+r72ZpNQMRhS0NjCJP6FgD6jrcUvOV1Yu/XuHHVQ72HQJHgztp8eEn2bCyLegCS8BFiC+POZgXzHasCunEL+MM/GvGFz4248bxojgEHt9BsvxK/eSnc5w4QhgnIpeH9EKooee80d1MDyvDcc79HGxOXSN96wzP39KHcnGnj4jImCKbwgE3nkrga00qePhocN2tRSf921v4pE6bKHoKZKM4wd03Dskmq473OCEJ0c+8aAwnhReKF+BLNe+BMwXd+a8GZ+0b8yRWLQK5TFpLhXSlAPe2qfXtWcOUa8OgfAM9eqDg8qJIfwngIrCRSuC+z+QvKsmC5b3EDk3yv/mHXuUtw3v1wBUPtS3TPbX7K//sWJe9rArqjpoFMIGuaIE6i/VD3+rsVVk59fhKNDBGpxul1kwrLocxORbkdnKXqJFb8EIM4O+pDp2SKFEs9nsDZefYCmobpKlvyBsysBE1a0eQa8t1vfbjgbW8BbmGNL180DMExN6p6K7A9GPHv3rTw7rFTBY99EfjQf6u4dGXEzqIo8SVsIA8BgoL8pSagHgLj0gZuWBqzxflDcXbTSfsET+7zU7XPyaI5XxOBxBZG5pdkj0c+a+3hYQYIyPKVvC5gYuuzBiAy75M5gSCSlKdQ5kTTGLJvkhpM5mwdPn126eVGZtllMzMgGkDr9VoIrWGFQP4CzqpLfcWLThS8660D/tRLK565OuJA3DzpSBLfz0OyG0WaTwpObQB3bRQsFhWbxws++qmCX3l0jU1hhkULUsk6NSmlpU3yKBr5M5WfBSAFw3LiJ7nLOarH/P8069dpbnpQfqE2dczNHTVfA3ctysepXUzedBEA59A8bLlT9S52zVUxv7rdbO+OkGl0sX5OQDY/moNIbmeyBkmVuf8+szNWRKPOBMj5a1GnwKie3LhU9IyGP976yKBSv19GPHHBqng10eQpZ3m+WYDjA1TqT20UbGxKHrXg/R8DfvP3RpzY9FkFayvCYL5Cl65FDUJ8b/RMPQBN1SW3uYvwuasnRPPTO7IW0BKFOO0jnVkwlUVq4kEaZaxaWj5vk0ITcfPmM5vGKODU/+/MQFeV4kELBx063Sp7EjGypHwNcyJES7WGwVlNVeZqneA2xVJm50SyRa3rwENJxYkqlpuXIzQA7S/8Mw8WvPObgbMvqjh/dVRErock6Jxdk7RFKVrXJ220924VHFefvuJGLfiZX6r41P8DTm1DiatelDKseS2as2CDpQyw8Pq/PM2LBTPTyh9V8S5ADO8q4egJpDJ27mf+odB2W6So34hPwGjnBTThty9PKFyfs9M3In/ZB2uSmsEc1Tw9gpzFaufTNLs+nccfGCTXEaR1ZtyZVcpKfeJBpfDBFwPn7h5w8Qa09kn6CzZLxUtfNOBtryt4xcsqbixHfOE5S5nK2rThRGoNBegNBbsDcHIOnN0uWuS5eRw4f73gfR+s+NKTFSd2xCU0d8y6gXyIEyXfffyY4hnM7jWL9KAo0al+j8Ofhfgtxm+fyWcGZGJnQoZ34+6eqn0/E5IM1IZF8yqMRIUv34O6Xkvkwk5fXNct1Biqiw4Gk6XSIM35EjE0qc+VMPJXJIi8nFrKrtq0UqsYulUlAAPce0/Bj39/wQc/PuLWIfCnzxW84iUF5+6TsTIV569ZMEeydJLPl0STaKsNqZYcoMQ/vVFw77YwELB5suDxJ4H3fWBUxC9NLOORaRY1dV7zoPeaTjATRqAWbG6zeyWdy0ZhKbeZgMjth6Z11y4VtuT9pYST6Kb2o6othlV0GkCHD7mEh5pNcYLQEP5iV50alb0ksI9sz7YtmICVL4lxmLOPcSe80b46NtwcyfhJs4i2iQPLVdWQqpRk3Vhanl589XMvrvjb7zH/XVTf9UPgyk07hmZLMnYSx1najCEtNBV7Ly7e3Ih/Zrtgc0OID3zsM8C//JD4hNCuY/mMNLPoIUwiWXlkLY+vmwzMYLwkVHjHEO2h9QExCLoxQZsm0oSwqWyvIWSQi2YjTSux0LEBZDUJsTCXYhu5ltWJv961UqUbTXackbpomU5TrGLREdNPqovVwilo0exbX27GghOJFci1liuZGdAe+1J+7dO0d7UcV5ozbL7RjcOqRDs2LziUnP0SWC2h0i9SKih/e1axOzMX7+4tYFMKPnaBn/+Niv/02xXb4nLKglYEYx7PSOPa6NHkc414RkH440zUpKAPAZ2C0ERsHSLZYaim58NqJs1MIqtmorvo+QIzAWQibcJlgMUvmAlDfzSppylazXED/XJmqFx9MFlBT8H0N6t53Hyol8Ah0IwTpBL0YHDP/rFP0U2ESPD+oQyUquqXG4Iv2JMUrh6b5QOv/eg60RZHUqlzZAwhxJcN254BJxbAPVsykgbY2IbW+P3ML1b87mdGnNweWtVt2GvO7bV16w/z1HT1vEchJJmHQfFzXtNHHDJ9MOOngDHK21sFcQhYADvTdsJIwgRy4ocCv24msW2uzQmkaxeSRi0wqZfPUb4E+Kzs2AgcgFzUIv+mdsjzbPV7/KbSV2R7GAwWYNAQtHYQ+Q0LthJiSnnVLT8rV7Jqy6XMCTLwI9fRfkIxFTJfgJK/Mp9dmEQkWzTG3TsFx0Xl7wAX9gb89L9f44tfBk7vDDHOXtUzJSsSWX4vPKMvacSMVMOkTX1+MlZoAqZ/eyTfa4H2GfUaVOWT4Hbv4sWEBkg1AYYedUhU8/IjLxCS338bD0Ca2i3xpaMKxdU8F9sGDCb3JxZvHKXFoFrR4nltApq0kXZiiUXldBaRZ/LkelJXL6VXxlTmxh1KNE4YYGjfr+VaUrx55FJfTN1uLsymn9qSTglgsQM8daXgp/7tGpdegBZuipnQSltXya04M51CqvfbwuWs8iHYI3jrXDPa5Ujw+Ej8dlJoOiuQ8wcmx9hQ8oX4zvRy3xo2TiaA7w3aipmIkW7Rmtyj7mYOJvnlxH0dQEmp3Zh7E1Mm2nUIJKlKNbQbN5eTRg1fcAp5uFNezSxIXkCefUdRIh/IiBkep+Y3HEfQrn3D5zaOTpI6Er49vmkFIFf3Zyr5Vy5XbG9Y2FbDzpOiyxAT38Po3u3Qfqrqzd1JndZrdX461i0xRqj9UMKpgkpRvoWrSWiqf3Uf0+jZbgh1CovOdUMTgW1jOS82z8BrLt5tNWlOfJa8681nEJSPec+S7QjX1GqTEC42T/kmSmfaOGMSrQFsxbZWnSsVOfR5NfnUbKf0E2rtwGhJHdk4SeNqNnCn4Dc+vsYzF0adLLI69IOYgtkJ+phzbyCY2rGFaV0gcsBiygAZSHMPmdLN++zqLSSeJ4U50efMPahr14I9Oh7Hpbq5ms2cqwkIJB4c4v5fALvGOeGmJPARmSkvTMxahHEGZQjeRB60nJNFPM3LF6fx/9Tyw7GppllSYYmfchiKRhtDqs7ci++gi+lMrW1l8xZcsumJAu4LXrhctVtHys8kqNTukWVWfc9e1OdRVUfzDINcjdHDpFGDcs+Sj58relswrU8CaRBHjwo3MycejCaeeFh0nC5m4C8ihTn3wkggJTyQd7b7KfzWSX3qPwv7kl2+5JfqxtMFDBXkWkCltPf7m+vkbdPZlyYjcE3OWLGZGT17dUyoZSeXjpPVOAK0m3e9KDp8SgZKiFl46OsHfOqxlQ1z6Gx1I1Len3bEmwuRJ67iOYXqNlet2WfRSmQy2+e++YOMHMEcN28S5dYHo4VqDnwwFtF+1jiUbddcPiw6pX9tdGxbeuqj6zjTgUvecEp6Tgl3gLErJKDkEGlQxQ2oWqdmnzItcPsx8cG4WRPJRujM4KrEE5WeexmE6oIXGExayQSSZcH+HLgx2JjZ2VjxmocKXv0Y8P/+GDi2YxijDV9Ox8qH9PaZuYiJTNTutLtKo3vEFG4KYr+8UCYTXhA+7b2qfEX5lq9Qte/RwjwmVgU44buoqXROtMOjnS7T8SQhZanUOEKJkZu2iBUlsCHgVARK+5giJdZzz80wRtCuK4Z55bePKtWSMJ+Yna8dJkpuRAgv4dp51SigRO+kKofRTHlI0Gg5GBhUZlhbL+H+Ae+n4uRWwdVrI97zXXN85KMVjz2+1usxypkJSMGZhnMDx0y1ZgKRxBPTU8eoIfORMWRuUfV6r5LsCiZozaf0UgI0TrGGayI70Nq+UExGswmhJVu2rkzy0UxM5HQv/w6VzzHxkRLNhCfAFJ/Zj0c138agpEu7dBqxD4DEb8EVziPg3J2KjXnR/nwhlkzkEAYQpmAIVIgtYWJp1lhJP76Gf6uGk2X6KEGvvHZSkH8Z8de+a8DpYwP+1ydGjQhaatfBsIO6ttFE/ncgaPL7GdvPNQ9kYrqBjPmz+mceCR2TftVyUtSvgRx3F0l8uvPBBHl8XzLBLhhdLiDq/niWzdSmUvLT3xnYhAmhbab/TlWUJCIwgKeO6REo+PNcPEuxcvFJVLc4cBM1r923G8DuFnBsq2B7q6pvL+XYcynQkIFTy4oNCQAtCg4Pod24K3EjJZcgTHBUIackS7WOZMhkPO3NKyPe9fYB958t+PWPrm0szWA9gLbDtnbeS0uH87SPprF6bZBm+SfCGXO0aWEazXPtps2llPgAfAxKNWZqUZ1k8NOL1FwacRUQmd2S6NFTCaPfy5QkAVBLUVKFdaNNFQQ1U9CIf3vwwr7R/l3jAL5e2eCBTMCaOQ3Xul31xYubJ5uztWHSv+vSv7tVsLsDHNsu2BZXbnRb76Nm6TMvvUx/rVFBYQo7cvW6rH0J3LtbsLxe8YZXF5w5NcOHPzzi+rWiGkfrAyNSwnuitLVC2nwGcAaK5k62YI/57H74s6tzxTR8JOJriDcVgDabTqrdFmhIhb2NEWStc8v1u/T5IUYRoHGiC5e05gNftPu4jPQR5cYxJg44Wii3eRQtoOQc7+Hk+Ax7A5k40gJS2xyLf5spIehTuy/h24WMaSnatXvPiUHPFpDMoCxe0rs6Y2jf9mFj3vx7KdvSug2p6BFGkUTPEpiPwLljBfXaiK8/V/AD7x3wnz404vyTwnTCBGLC5EBuqtZmSuhyBjh0zdk8CgvUZE+Ae61zBRWUGvE3MvGjDtD2LwLp6VcE75J7n82A/ZsFnebqYrleDTdOo1GOUMPeG9gLTdARP6H+yIAxOdIPXYyegRwIckQS8QMOrSRWSCYnD0sU26iRvEVRgurfG8Dx3YKT29DUr5SGHb4AXL5StQzsRacGrE9UXLxccXMpdfzWWCpgUCp1RSWI1pH27pvriotHwLkTNrH8zBz4G+8Z8JFfH/G5x0fVPNqsmvRn/HSdOrT9DS81bSrqnCi+poBOT3g++Dnb7obUVQCz+56xR+dpNeDtXkBTzb29NyZQ6deIETNWbfJEpD0T+g8q4obmAAAQAElEQVSTkrSA2sRkmxRRd9XCluWjf23eQ0tcaBjWvQ75QxUsQ58iIdq/J9pAGKFgZ7Mo8eWCv/0bI/7Lo1UTQDsbwIP3DXjoZcDrHhlw/wPAcy9U3NqTtG/BUtrK5fu1WcMqiG6tgBfEJB2rOL1bsLMGvufdM/zX4wX/9xOjVhTLQAimy8MEhCvWUsBh8x0vyJ6y0kdtvQNsJX6SfPnb3ufnNSfiB9AkBnDTau5ejuimig6ejqL5g+DS5s4xmCAI0RbaAIchWbc0UQ3c4vMWsHGXj9yZXaR8Ejf9XQ6h8Nesw5hJlGx+WrSPDKBqUpowHO3rQQli20fg0lMVH/jIWu9H3nOwD/zRF0Z87vMV//MTBd/yjQPe/KYB81MVz14cdYiDFJWKNlgfSp2fgENgbwVcWgLDUcVpOWbhVsV3/PkZTp8s+F8fs0EPYmmC8dWFcwyQWrQJmkPd8+hW69NXTRCqX9bsfn7refG4SKI699b2JLXl8Q25lJpaITUazHMUK3eWhPQH8VOwI0n77eo/+YNZ3SQtwwgVB0yJ/VcG8DvJPQpWBGmcOvo/6LCl5BuHXXR3iQdYS4OGGPjFRlGEL9KnkrVZsHcL+MjH1vj0Zwe8820Fj7xqhms3Rly+bJhTPARtRTyyqWTSxn9Fq4grTt1VsL4x4ptfX3B8d8B//9VRawjZ0EI3lzhH7oFpYO3hj+hfYwRF9bK2BPjU7XMa0Hrm0Yf6GvesA3x9KV3Y/BRddCilldPBoRZmNHAXi/MwI6N88eP+eC4DMzCZxL0LjuScA6W7nawlr2j4Mi26FUO4X5z6Eyze3Y5qy8wo4FHqAXQCh2cAIxch0i1VQ2IqtqSbp+IDHxrx+B8OeNc7Cl76QMWFC+YmypwBBftHVkSiQyD8WifvKVjvVZ0AurMz4NEPrXUk7CCtZWmCWTw4vNGnmGprtzMD/Xu6efZaI7xud2Dp/rDFKDJN+6AgOYQpF/X0JWXyPm0ObUEec5GiuCCFe7tK4InPn282S3/n9zvY4+lcDF7Im+x3HkLZrsdunKxCQ2NFlNG/lrsUx660lqsmCS45EmNYWhxhc6Pgj79Q8dT5im//tgFvfkPBtasjrro2EGwoLV4yt3hPOMMTVafuKRhvVnzD1xXsfO8MH//wiGsveGs5ATQTQREmbxlC0RqRwtWATwlcQK9I3WJuK+9jAvbyDKC4zxyjCVPRADQ1ktQQhCsSqj6rqEDmXrSZqnp6Lm+wJPcP2Je2IlJz53KlC9275k6S8LoRnh9nWZl6H8m1sY21nLB9loUnqUt5koQpqeiiKvA3L0J8+4/85og/+VLBd3x7wQP3AxeeMYmRs4wEF8hYOJ1X6LOA7jpt9YH3bRe8+3tnePzTI55+wjCETAqRNjdpJpXvlEGRuhZPbum/1eb36/4n74ECrcOkE06i/iZxswuYid6KUNys+1Cp1mpuUVQneNtonikfo1fzMaU5MZOAT24cNUXVsGr2R9WmpxHsigG0irpVzlj8oKHl8KPFLmei+qFGuSCjZworHM1VOc0epviFNHGsrKVMvIk//vyIC08XfMc7Z3jly4Fnz8uBSpa7WO7bSWVSVaTDoCpw+njBxlbVANQ3v73g+puB66I91GQUHFyruPZ0xbWvAOubwLBtzCHBB6srSBO9Qmu0ljy27RMEq9ZMYLOB6XxyCHFdmxXYzRJ0TT9nBUoGJi3dm0q52OzAhoY01rWViSWXL/UVRHxBsm3ePEFtwZsnCAzXieHkOBTC6wx94FLUDXBdLk1k2LjphCeY38iMAL1uU+sSNRSPQUDiB39pxFu/qeBtbxtw5VLFlcu2HYf7VlMoOQXp9B13gLN3F000Cb7YPgYsdl3q1obk8fCAvWsVzzxWcfkPR+1LkO5gCpNULjN8bvvcjtTJzVvZjJkpSHGVqf/PDqDUP8AglGI9AdA52BPuVipkVHXO0eye2Gl2l35m01fNLjc/NSp9MveF2nf1qIWMyY9OTNAOTrT1Wd9dc1tZIxA1ATmH4WDRTtBMkbkUJEEk+I0g2h2k7mXF7/z3iovPFLz7uwrOnK14/qJNIDs8MHMwbBesTgEviIt4ctBpoTdlfKwMfzy0kfE784KtxYjdE2t8wzvWeP6+guf+B7DaGLCUYRPSLex9EsybMRBG0CeSbuPkJ2nwPBOAxHUsZyPiTcuGCWUY2rWyurDzopqvxaoji9cI2dR+G8Pe1KhcXOZ05ekgOa2ZiihZKOHnCdn+WzkP8YcR2gtBUlmZXEPn6yc3UYmdiT8pWImcRVoD6/LlJ9LFGWhJuZifTSQBoic+X/ELPwf8le8dcO+LKi48W1EX/h0ngFsFOHl6wLNXRlx9pmJ+UPQIu2Mb0ksojaRA2VhjFLtx9QhnXjtgsbGJ5x89wr4wQR2wkoeeG+AT0VwAc17BFtzWG023qekjF620uEObJaD3HzMF6lLmIqwlkGbAqG0EwXyX5QskSXvfAAVjy4zsMWvXgEjyQcMNaQ2kwgpUzxYW9gllDvBMzRt3Mw6g14jaey/0TDH3YEJWGjPCmA6DLDz6LYBScmtr0WLTxaLg8iXgA/9qxF/+vgFnvw64+AIw36l6wNXJewc8/cKIS09W7Fao1EuZ+fHNgq1doMpwqO0ZyiBx6RHj/iFOvXrE8vwM4+ekI2Wh5qdIBCo6pjg1tGnS21F9s+15bHzMDcqFO6y8YkTSmkbWUjiTgjps2fINST5+VvlGMJvd2WxPLn2m+m3Zv+4mCAo53MD/3TQBbT/dJdbfteZRVtFEJY2OjjcbOi1To1bT67OsWzaHJVNIvfdKfAeoSRjEXZSkk+CCD/9ixXf/YMFdZ0c9yu7UsQG3Du0omG13PaOilyeryiJlhpAUFezOgStHqIe3cPJ1u9h/smJ1Q9bi0yjpESdBMcLZms12swaA9Q5WAtYX6rRaw8BgcdIoz2k2N/CgSC+l3nA+6TG5eh0DsLBjAvBYijRpaMhFja5dO7tlhKE2oLZhg0XWRuYKZSYiJujsvmoA1te1Lhgbt5ZKuycMKT8Rx3AKNKAoWUKrONq7WfHx/wy8+28NuLkasbEFfPHLozaJynuIJ5RfhSIyZkwCCDwOdpih7CxQr+1jcc+InXPA3vUlVWJrn2DqPLRVO7KGWktLxBw70e7n5s8uFhAYoZkDiY5LOlhG1d9G8Fa14vn6qbsXREjjy9jrxn1kVEr9VvsEI420y/pPKSIYC+ZpWglvaFjVF8eCCfVlParYqmrTZrA1rIuCJbVaSf4+mZNbsQisBBdIpdELzwDPPAHc9QqbFH7jRtX6Ackd6Igat9+jzCySGcIybkxiyazlEldIOWSJjTNzzL6wxqAjTkY9OMKSXR7TiJA5K6C8B0DD3q0fgGa2q/9PQLExuyf19PN1Lc2hMuE2UL7ZmOSnp4qe7NsHEEluH0eXZsYgEAggwxMdfHab2WgzPSROO8C4MRIXzaSHjnOTtuc0HpWZN81jOPqXTZJNU4xBDZIYTX5yuJZMEWsPgTDbKXskWO7iV4Fzry64cXXUGoO5VJfI0Cc//ldOBVvL98rYOAklSlpR6tR15N3Ko0krzE7Mo2Gz1f3nQtzUKk5tJuNvUr9GM3Xt0KloPM1Yga6xz0EchnIgIedDv0n1MqiCGXsy1ZsZgFiBdp/gInOZc6tvoB1J1+oDzAXwNmlOxUqMEx5HCjhZBa35Dea/SuUvW6Ha3DzGFZgnMClpfY/cHAtvlw6gti6ctHHZv04lXjL+TbyPIx0I2U8v1+NttGVtxOpoxIYcHDCT9iInvHxYgkDy7cIkHLSZTl+h6xfFobT3bvN75M+B0M0Ekw45HpIkv84GlGFWDk0DBMJvYJAbYoPa0785ajeCpTNqOrvqux2pSDclcRoXS8FocgymkSgtwteqhUXalSH1JkYt+xYmkLYuawJN7l8qZmGmUCTSTFEDniUTllm3rzFBnnbYhi8DR7cqVlJddCQVSTb+jYkoPeFEzP9SxsGtsBjWKIOsQKZRrGycnY82Xd20uUIxI5gBNUo4TypzZmaRK/M2Ed6lyeW+E0854chM7CZSBTwbFQPIwRcJddIZJvoiiOoBRcT2k9rPYC/3mYc0RZyBLpidXhNxmJxOZSiXgMXXo+6LS7+AMn3I89ksiM5aPE0X6xrbhDF+H9UiAiC1rl675xQO1xgEXVQDXtefF8kv2ChVTwvVuULCBH7AFUvQ5fygxTBqUEkvJAvZ8bz1sMDRC1KUOtixcb5ZdoqK6yE/VYWp7oxtsgYIzeWniPJeTXvYODxqACW+IecDERA1AflcuJa8mRK9Udhe8/8lptDwcXZjWO83Ub8q9eF++b87LmA3EAmhxJAjWlX1yaAnI/7CmWCTTMCilkho2WeshMpdwVD51FPOZHQ5k/8cPnUGUzLAYQ5cvgAcXLbziaUPUUK/cs9yYKQwgty+tJnpeYdSYyhtZhJClCtuzPWel7fm2HtqiRXmOj3UTmHzGEg2qS6x/J2bR3N8JQs9NVacdkr1bxPQaxlGOSlCTcB+DupQ8rtzAVpYIgV7eJxJmwHsXJRyA31+n1xK89HcLR/RTpzI7iK/YZEePeFTfWCTfikEleNZdRK3l4MthiECOYx/0wQowMnxhDhpq3QdSrkwRiOMw+2ulDykSOSJTwFv/M6CG9dGbBwfsNysWEvV8KHhPY0oyvziYTCVLxTYnaHWAcOxOW5+smD/smiAOcaRQ9+9LbRykKXP+PGagRCY2N+IWt2efGOcQ17nYRg6GFuiZrrJ+7I/e5noPcqnG5QlvPmYLdo2mjrvgheJiNm9I9hrdiT8W54UKpU1GtiRm56NWrqs5WjDqNKvkr9w6V+MWgeotfOzmZZTtXNyrFTMaglbrN1yFqlCKVXLROQsBZxCCqNrGVhsAl/6/REP/pkBL3n5gBcuVRy7FziSghDJA8jQCjGPwwzDxohhazTiC4l3Zjh4foHLn7qFo2GBlQw34IBDnd9jGVOdWs4+f1oNau8Qor4oJO+vSX6TfvU0hxF1NqLIiZFz7M0H1OvZwe+mg9wGiPqzaZhQ0S101R8BF74e/mmza9G06DtK107n/By5rvOEjAA984FHs/2zUSd0Sv5+Yz5qKbhoAFHLG4sRW3J2rG+Y1AB2gR7+nYdQFSLoNNwyoWbW7xPzGN9at5LMIfzkr434tpOSIwCuXak6NrZuA5D+g5X0Gs71sIi6IaHgiuHkgMNrMzz7q/vYuznD0Wqm0m8gcLB4iruuMeKNzJji+i160VdkdX+pyWwDoXRopuzPIGfF6VSP66IBrhoXmR9KQBbp3YlUd397hC7i907INlgqmYhOXdkvEkCfyoiXA+D6TZm9C52mLXcutfkiCbIgdf2cCTZmQvyKLWEAmQaiJ3kPmEl2ThJGc+C5i82DaeVsaSxNaUmhdgBDro1MBa1d1q25vpIW/t3/MOK1f6HgwddYv6GAPz0hRKaKS53faZ6+ogAAEABJREFUxhyzY7JA4NqXKy4+eoC9K4IPZlgvB8sE6txjExADbQ30pUHoHd5K9jlAH/+Ok0VmBM4cQ+LjUS1xclXmA1zqcvfODNbalMKhAeQaMiC0ivJjXyCPnmumo3FRgJOEcqo0bA52Hs+TT1U8fA64Iu1Zcwm+DF5ObUBQ3EHBBKIBNmeJAWS2284M4zYw27eJYee/YmaCySMukFIzRJVznzzh9zWXtvnWEXnzQyd0YwH84W9XvPDFggceAu76uoLNE3Iik5kLKSK5/pUR1/9oxI2vrHAkvYlC/CPP/qn97+P7LHjNZqg3996CHsSnZ+VrJ3B0r0kEAjNvudJaNMUAl6Qg5PmYxOFkNeJLUDIh5exjRk9Krk7390QbEtG/vyP5tXpYhOtgJT7j1htStl3xyBsHjNtrHBzYqR3zUUqkB2v7VlsvvX9Vu3OEAWZ6RvtCj2IZ5ej27YI/fmyNS8+Zy2ZtXE1/hddRG9Lv5uhEkCuZQg6D1HvgoZftviStKmXo15/y8wR3rEVdtIAcJFX3DN1KZbMWgsjoOq1zcOgX/YCOW+64pkaCThM4ccIsM2Ck0T4hPonuhNeH3vzz4jk9576zyobNqm8ED385/dj7EtjIPSrOIPRTu7BrVlVdFYMNeZZGzit7wGOPV7z+jQOeOj/qxmxihg35rU0gZvMl+CJ59mFLTnDckqoLlSjZvFv7wO/+NynE88OlsmOcNnNgz6PXKdq9tnqBcP1yuJmbS1TtFJFEEKtr5KyAlZwb5OF/43c/jlTmE/hU1JYDaVM9Is6ffHyu2aS+ob3We9FMgaF8U/nqPYgWzYQXmzofNfmIgudkvy446ZhvyJQOnz4r/jiGlR29aSk5jErq19yQIGPcIgjk0u+uhrCgzOj57BPAPWcLXvqSAU8/J5k2mfI9YD7bwGwu3TgG/oq0cUsYUMh30yaAy/k7H/6lQ1x8TvZbOkQaZKLE85jbGYMk3SSvFkdQlc/ACZNM6Sg5ahINARcvKct7J4WkOqOQEVOLeEbVk6J6CkudJHeYkEo1GX7NjuL01KiZwuZbvMTWu3YwZQxQrL1L9vuCaIBnJW+h4XNWmU6/KIY692BQOTmXd6W8ADUFQ7+0vTQR+iyiLaYFeODTbBP43d8fceOw4KE/Le5lxerAmjsPtJHRZvZtrQvm2j1sovbk08Bv//oRvvJl8ahmCtC6vLoz67RyqDBDlj0euk6pBMvss0XVmI0LBsgFnG3QSngNVp6VTl1h/j4OfnDglwAcG2q6Ke1pirplCrkuIzyDPZpgGoTYfmKFEF6YQNxAq6WTjoln52WsFyvq5VJxpq24uXVdfQDD+gyq+Hs1zU3pnxxLko+TsdM6Lehj9t8kSU/54vEVMpxJNmBe8QdfBZ69WvCScwVnT8nBjRZYkYYNqcTZG4Fb14DnLwFf+uIaf/L5Nfb3JO4/aC+gVRI1lJIfrTii+G+WjTEqme8hJ2NMUliA0ryhNv62MXpmPg9RT0yKFeSa9OfpIQqm2euQcjXd9LCUINI4kx6cIdI/6hG3Cv4UAJoGUNdPJmrZoi8DuCg49Xqp9XwFzqjl8zths2lYGefe0AuyWs9+RSzas1lkFNI+3BOtwrHMnDGBRMnsjskUsgOiyqxTCLi2N+KzX7RQr2AAzfhpQq3g8FbFresjDm/aKZ3CGVLVq4UZJHyXu0jVMKwfKKmMmvWLqQO5I34QrmXsuskqHk6mxxT9C0l7WjEGsUfqwo4wNhtvfSSuM1mY4QhLs7DT4iQK9pT4RP0u8ar21058jlfTq5yHHnNo7PoEUF9rZzBruKDzMzmcsLc94TO2ncpI1FkjrElwap5Xng5lzke/CGNo3t2GG0vFsBRMip3iFI/xSI5lk5Zued3i7qryfS4/awGVHlpL2DKZLZJmPy2ZkoonJ8TPiRjedhN313607cnk5DxCa7rxyR+pJpKJJmYUrRo7AVcyKoGeCtsY9t78fQmWSY5JzlEyJhDXr/pvX6xcVZbwhDzVIVEV9XE5GJOTJpr276dU8ieKMlO8PwOnBgBZ9ZPqk/xA5nbapx3jYqd+2YX13jnVsx2kbdIl7pPU5MupW8IEWoplr0XxqG+kncDV3L7IROr1eJ4ukXhfcm3PLYoW6jnSrq1cLe6dLmPy26NgM1xNIXwe39pO7jCJb+1tUR+QXGu9j/BA/LMC9GTYhSfJ7CEmYO3gT2oRvFjS79sqrfC4MoC3H3zGv3Ww83UI+fqfyBJ6yDfozJt3DNAAQzKAel6PRbx4kBHVvv1239o/J0UzeiXpBmKxhfrPogWM4DLsOZ/AFVPK6K+nWoVcvNpCughPJtKp6gZyfEsbCp0BGBNFLErNeXYGbsKPjxZwlqexWIVh9VYGrgOoIm2dws8ph9IKOxLS52NB4if1zzQ0f+RrbT8/YwxgRPp9VEioYjeXAwTaT9reOSF+tUfL/XnBT+IOZ4xkKszt81M9Ve3bxXUsjBCUTOYcKwMbFLdK8YT40hJg4eBo7x/I7mqUeUU1UT/UKux5YYDHbWnunElVTfycXo/Vx6kA1YjbTvHm8AqOcY05ft4LyOvp2UKpEtvqAX2OcgBrr+Xn5E8ifT8uT8LjQvT5fK1MQLdPEz9xcpUDsrUUK2IPVWmu2FC+/QJQfx/AN7kF1dRe13rcFXfk2jp3+1Sy+bcBHSW8H7zMyBlTpCrx7piLZtB9VimXoFADcBYqNenXgVEcHKUBlTw6ls0hLUASqnlqm+NRQ2NZqNkHLbLI1WsJYj5h1FG0Y1p1hkIUn3K8WyI+5xfknkvv9bOj8FqGsps7HACvuXnM6ElF1Iyqf26IXyRfiR8qf40qOWliCbOlVnU6FiH+BXO2qhQvV5mH8FvCAOnw8rZpZAJXTTFhoq20c//o6yjBkzHUwAzdSPnTS+Fp9HhEvJ60peognQ8wefQHMjSMkBk0F3aQEbrXqg18oN22holcVz8xJVTtHkRKnqtOGeXBTHFgZGrYYCu42nsvG8s9f+R4hoYjPe2nn5iNt3yI2X1nAv6tal/soDwc8Xsnl36PYUCLwo31t5zhZsIA1aXg1wD8Az+Avc/dZzXfVau0N6SwgGmK5KyaZnC59OrFQPzyHjaaOgAMiXAiBwPESRzWN8AoWdcXiNY3SCKr5Ohzb5uiO1laSbud0ZPHrKf+xEnbWQzP8OHMmqBKGMBGu/hpX/m0T5d6HnhxJ5Rl8YhWwKn+PT2RILYVxZjUG+ATE6DE12NXXZJcgzYkjZm//mvuwYxyD1qohIpPF/UGysPmONU4wnaqOm2pUQzQgz3/13T6qwlzuDBO/JwjyEfJuCqMrlmWh8UMAMcG6aRtEkltMSd6R4NKNZudgy8cvVJsDVY25kQWAXKg1jAEz+vLxZhtkgfn+YSt94Mootva+xzVvUuYooNU6XBNZhsj8CSmyVW+EF6ITWbQoI+CPZd8RdDtcI5oSLGD2KU06XGM9dMkk7jYoiRknYK7/w2Af25AfdLoKbAgVwu5hAQYSObAQB7Rfgv+GDZoQRX60VHM6MRVLSBAkCXlPo4mH7fK3sHcCsZx7pzJ00bcptr6NKRpluoAFJn7BDQmZ8jAqhWYofPydBvdypEu7WiWmNef+gw5/paRwg5ds+jWMYkQOyp/I6ljUt/ZfJF68fuVu90mtjkyjQlUAzCTpF8qNJZvU5pLdaIms3xJ7y/A36+opynlNpEjqXxnXwp9O5Ha4/1M+WZHOCpbm68dY+3cyWeIYgzgZ8MdsmYIZJ9awiKmROJ14d1WRRNTRjIDVH8usfp8Pp9LI/1vVfuCmNWU+Gy/fFBDuHfJ5avpfhgK75FTCwsTkA6J6B7da2CvuXhh8yO0618UTNVmOEQwRRrVKq6g4v1ujqVO3cfFKxzXmYGXUfEzqPhxd66E4V2oqQ0STOwAAuv7Wg440r6el7ZuFBLVQUY3FNLtfS7P5nFs4wTMTWYWq+2M96TO2OyX32HecSGgo7nI7mLi4XYUSxrv5oEdHeWWm1P8vAA1XdN0SvaoIuuX8gzetWN9fw3dK2Oo6meQh/59Vi18aoO446dWIbYs72eAcrnWKt10OjhfQ8FOSPYI/lQp+JsFuM/xYwR2W4jXPX7v8aeKUE8ggjte+MFy5hwlpIpKZoBq0sbDJvWYpd7r8zissvUCJltNsBbTOTPxDZjlE05mnnYN4vl+WA99a6bopqY5Q7CeQA97KCS8T09JI+07lc99ZPWOMxJRfoA9DfSYfaf0y0Nj/HoUSmTYmr1noC5/uZVnCbB/Fig/5Thtzc/buYEOTRQLFOwV4EcLyn9QObV9jshUnfj+4Sp6TZvZfDJAUhAeG7fKVzIPOdbsFE8G6Yne/G/53uj/n7h08h4Sqan+LOEW9QqGoBYp5XaJn1wju3w6w88LNa2Cx79TIpT58MgEjkNRhofUcv/KXCHtyc1zBhDpFztPwGco1YmfQHOXisyd3lVXJf7Wj0oCFSr9irD0LXObGuHBkyIFTMqQHwTwzoL6ffKam7jICIb4pwxgc/tayJS4oEk+5wo29RSBnjhhPNfpp7HqQRRX1Z39b8TMs4zbwASz8YzG3TY8oTRtSU0wxQ69vU9M4rMMVHOR2kn7mh/uhbM5dZtz99G04ckcT+lS6i2tK3l8Q8GhRTvPic29STPoWdoK9v4ditBUG9ZV9VuY3e6lFW0YGLEOpYq/jlJeWVDeIIUt/uEWCGrBgCaCOQjgq+zUfuQjfJdC9accQwDDVJbNJpSYgtGYhJU9WbVHskXAndptTj13xJ/dx5JDwzxyhePaOTK3uX02ujWlbXWsS+s7tNv06GJy+eTNgUkU4bciV2MGsfFC/DHi/GQE2nsbq99a5lnLmb2lZPdXfsvi8v31cAWDTm4CGDVrKWB1uCQlLPGBdwD4vQK8XIqcSyliIpJdy1kWMobjhHDvyACkvl3AbiRxsN8Ip3PQLQpHIrlrBvZot9vR7xnkcQZvIHhWAnkOvqFvhHvLsC4TQBrGZWl2Qv1cowFWd13p8iWGJ3hmGDxi+BrSpQYg8Q3ps7LHCjrE3mtotEEIJ3IcnUey5WkuUopq0OTzQH2HV/AKDmghKJcAPzSqBXZcVQvxxSu4MhS8BaX8ZgHeJIk5tfQJArSj41NIkO1eHmblwAR+b/x2d4U8levec0bNDk9qQ6NVshm/z3P4O6CX4u/JlrOZNQPHEq3kPJ6FmsPRfwoPB8DLQC80P9O37Uwec4ndvjOW732OTOVKpbNIubyuZdzq36eRZ3l2E26L7oWG0ZIrmd1jB+L9HwDfjlquQOM8Eu7XOkCtI2A63kxAcgV4A2IrirY34EqBMAF+rgA/4JKjLmIfJp5E9qSqR0p9EwJm7UisNw6QzEMNcuSN418maJ7TQ6fuXQJ7KtEejmWdnXoP2X6XVqLF1mtV8WKHJ9NTeV82yZxaNhEmqnSbh2Q1+Vnlt4cld+jbp4JOYQIXZ/3dATrT1FSk7sYAAAQbSURBVHEIRw7BV5ppLbL7eQA/1JjBalXtI4zVOAM0DeCL984ep5MABrl/0Qg/WKCa4J+i4EFX6+siXY+qEVo9QNQE5Hhw2riAD+HqtVLsBvYamMvDq1ss3hiE4+06Ny+5eAYMnYi5pdrVeiFecJXcTtrupd6qdHIofBr8ZJzEg13s5XMmUC3iqVtF+m4GtGbPia+2vkifpdn8HGHvKpBcy6rxGbVwjAruq0D9MaD+snOngb7W1BFcy8isaoDWUJ7+DtEua6Gou72/DOCjpZYfLUP54VLK2dYVpGaDe9xy+SnFGT524gt+zXTQUyaA2vA8Bo2qn3X3wQD06XtPodXm05R4Ymholb9q7xmBy7iWAGvakuXX7KqOuQH05yOe30AfCzaJA6xnj51GxgzxkzWNp469bM98eytBllt8DsDPouJ91poqt6iFAOtu8TbooP0WhswSmd0Xt2hMrWpawc8Z3CsFP1GAf1GA9wDlvah4k5rMVguthsZBoLvXrfUpPAPuZdjxlrELXz2dk9NJt54B3JsAC+0mFzFjA5Z0eRFKALshuWFJU4SwhOZqYfAWw2/2n1IfEb3I3bfnFtYVTeCehhcWqAaYboppYaOe5knkcCKmOCLQ8EkP33+gVvZ46naZ1Kcq7+ZG2VHv2i1EE8Cqk54BWsDeUsAqzSvX77JP8oU/OxT8bAFeW1DeiVrfjorXYCgnnUOTdERvYeB+2nzdA/a/m+um7oZLsZa2m7S3go2YtZ9y+83vb2qep5x1dp8HTaCdzpX7ArqUdPLtQyX7NBF5gU0juUS7k/qhyngA5u8rQ7yeCrdJMY1Y5F+20g6WJPP4ea3XgPJZAL9VUT9aKh6L4j05/0lAuoZ4s5fmwhxVWl6Y630Y8zaUqBV3EizQ/mTm8OtIAYnW+5RapUz/sTLiMaD8ZAHuLRWvLsDrS8HDBXhZAe4vKPfwkEsSR6KCjL/zvBzTBqkyh8ROg6wjOOPvzcGi3FPXBY4I9JjJy333xVO2CXOFCk6S2eoK25k7+npH+DaE0YM9JaZyMTrOolOqfQeM8Z21LGutLxTgfK3lCdT6OIDPFOAPgHqxCZWSVeZ9KOGbF5jWTCKyIku53fLj8txyAeHENHXGo+MjSkbvoNXZ1SLBBmMyUUvDIHUEBRdLxaMF9dEozgSODahnCnBuKDg3VJwdKs4MgJzAc3oATsxr3dX+XmkBtBYA6ffd0sEfwJb79dvS6uaEFuQj71NXxSKaORdANZ/tMN2xNmBp5o6KQikPd2c7H6eUZYFKTKJSPMOhpM2c+OMw1H2V8BkOygzLYVYPhjkOh6Eelpk+bmFW98pQr4urjVIv14LnpU8TRUu1LgDl+Yp6s5nm6NUYSik6M9vCvBqpTdVFFOFciW1V2JT87Ar9f0zkgaDTu7phAAAAAElFTkSuQmCC";

    function getLogoDataUrl() {
      return String(window.__kupadeskLogoDataUrl || floatAssetsCache?.logoDataUrl || FALLBACK_LOGO_DATA_URL);
    }

    const esc = (s) =>
      String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c]));

    function shortId(id) {
      if (!id) return '';
      return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
    }

    function resolveColorToSrgb(cssColor) {
      try {
        const str = String(cssColor || '').trim();
        if (!str) return null;
        if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
          const cv = document.createElement('canvas');
          if (cv && typeof cv.getContext === 'function') {
            cv.width = 1;
            cv.height = 1;
            const ctx = cv.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = str;
              ctx.fillRect(0, 0, 1, 1);
              const px = ctx.getImageData(0, 0, 1, 1).data;
              if (px && px[3] > 0) return [px[0] / 255, px[1] / 255, px[2] / 255];
            }
          }
        }
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
        if (rgbMatch) return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
        const colorFnMatch = str.match(/^color\(\s*(?:srgb|display-p3)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
        if (colorFnMatch) return [Number(colorFnMatch[1]), Number(colorFnMatch[2]), Number(colorFnMatch[3])];
        const oklchMatch = str.match(/^oklch\(\s*([\d.]+)(%?)/i);
        if (oklchMatch) {
          const l = oklchMatch[2] === '%' ? Number(oklchMatch[1]) / 100 : Number(oklchMatch[1]);
          return [l, l, l];
        }
      } catch (_e) {}
      return null;
    }

    function detectTheme({ force = false } = {}) {
      const now = Date.now();
      if (!force && now - lastThemeDetectAt < 500 && themeProbeEl && themeProbeEl.isConnected) {
        return;
      }
      lastThemeDetectAt = now;
      let nextTheme = currentTheme;
      try {
        const htmlEl = document.documentElement;
        const explicit = String(htmlEl?.dataset?.theme || htmlEl?.getAttribute?.('data-color-mode') || '').toLowerCase();
        if (explicit === 'dark' || explicit === 'light') {
          nextTheme = explicit;
        } else if (htmlEl?.classList?.contains('dark')) {
          nextTheme = 'dark';
        } else if (htmlEl?.classList?.contains('light')) {
          nextTheme = 'light';
        } else {
          if (!themeProbeEl || !themeProbeEl.isConnected) {
            themeProbeEl = document.createElement('span');
            themeProbeEl.setAttribute(THEME_PROBE_ATTR, '1');
            themeProbeEl.setAttribute('data-ag-localization-skip', 'true');
            themeProbeEl.style.cssText =
              'position:fixed;width:0;height:0;opacity:0;pointer-events:none;visibility:hidden;color:var(--background, #18181b);';
            (htmlEl || document.body).appendChild(themeProbeEl);
          }
          const c = getComputedStyle(themeProbeEl).color;
          const rgb = resolveColorToSrgb(c);
          if (rgb) {
            const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
            nextTheme = lum < 0.5 ? 'dark' : 'light';
          }
        }
      } catch (_e) {}

      if (!force && nextTheme === currentTheme) {
        return;
      }
      currentTheme = nextTheme;
      if (toastHost && toastHost.dataset.theme !== currentTheme) toastHost.dataset.theme = currentTheme;
      if (floatHost && floatHost.dataset.theme !== currentTheme) floatHost.dataset.theme = currentTheme;
      if (floatPanelCtrl && typeof floatPanelCtrl.setTheme === 'function') {
        floatPanelCtrl.setTheme(currentTheme);
      }
      if (fallbackTopbarHost && fallbackTopbarHost.dataset.theme !== currentTheme) {
        fallbackTopbarHost.dataset.theme = currentTheme;
      }
      for (const tInst of topbarInstances.values()) {
        if (tInst.host.dataset.theme !== currentTheme) tInst.host.dataset.theme = currentTheme;
      }
    }

    async function bridgeCall(action, payload) {
      const res = await window.__kupadeskDesktopBridge.invoke(action, payload || {});
      if (!res || res.ok === false) {
        const err = new Error(res?.error || '请求失败');
        err.offline = Boolean(res?.offline);
        err.disabled = Boolean(res?.disabled);
        err.code = res?.code || '';
        throw err;
      }
      return res.data;
    }

    function isVisible(el) {
      if (!el || !el.isConnected) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }

    const TOAST_CSS = `
      :host {
        --kd-bg: var(--background, #18181b);
        --kd-card: var(--card, #222327);
        --kd-fg: var(--foreground, #f4f4f5);
        --kd-err: #f16266;
        --kd-warn: #e0a733;
        --kd-font: var(--font-family, "Google Sans Flex", system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
        font-family: var(--kd-font);
      }
      :host([data-theme="light"]) {
        --kd-bg: var(--background, #f7f7f8);
        --kd-card: var(--card, #ffffff);
        --kd-fg: var(--foreground, #1d1f21);
        --kd-err: #d13438;
        --kd-warn: #c88a12;
      }
      .toast {
        position: fixed;
        bottom: 16px;
        left: 50%;
        padding: 6px 13px;
        border-radius: 999px;
        background: var(--kd-fg);
        color: var(--kd-bg);
        border: 1px solid transparent;
        font-size: 12px;
        font-weight: 500;
        pointer-events: none;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22), 0 1px 3px rgba(0, 0, 0, 0.12);
        z-index: 2147483001;
        opacity: 0;
        transform: translate3d(-50%, 8px, 0) scale(0.98);
        transition: opacity 160ms cubic-bezier(0.4, 0, 1, 1), transform 160ms cubic-bezier(0.4, 0, 1, 1);
      }
      .toast.show {
        opacity: 1;
        transform: translate3d(-50%, 0, 0) scale(1);
        transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1), transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .toast.toast--error {
        background: color-mix(in srgb, var(--kd-err) 16%, var(--kd-card));
        color: var(--kd-err);
        border-color: color-mix(in srgb, var(--kd-err) 38%, transparent);
      }
      .toast.toast--warn {
        background: color-mix(in srgb, var(--kd-warn) 16%, var(--kd-card));
        color: var(--kd-warn);
        border-color: color-mix(in srgb, var(--kd-warn) 38%, transparent);
      }
      @media (prefers-reduced-motion: reduce) {
        .toast { transition-duration: 0.01ms !important; }
      }
    `;

    function showToast(msg, variant = 'info') {
      if (!toastHost || !toastHost.isConnected) {
        toastHost = document.createElement('div');
        toastHost.id = TOAST_HOST_ID;
        toastHost.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        toastHost.dataset.theme = currentTheme;
        toastHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
        (document.body || document.documentElement).appendChild(toastHost);
        toastRoot = toastHost.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent = TOAST_CSS;
        const el = document.createElement('div');
        el.id = 'kd-toast';
        el.className = 'toast';
        toastRoot.appendChild(st);
        toastRoot.appendChild(el);
      }
      const t = toastRoot?.getElementById('kd-toast');
      if (!t) return;
      t.textContent = msg;
      t.classList.remove('toast--error', 'toast--warn', 'toast--success');
      if (variant === 'error') t.classList.add('toast--error');
      else if (variant === 'warn') t.classList.add('toast--warn');
      else if (variant === 'success') t.classList.add('toast--success');
      t.classList.add('show');
      clearTimeout(toastTimer);
      const holdMs = variant === 'error' ? 3600 : variant === 'warn' ? 3000 : 2400;
      toastTimer = setTimeout(() => t.classList.remove('show'), holdMs);
    }
    window.__kupadeskShowToast = showToast;

    // ---------- 顶部工具栏直出入口 & 右侧贴边悬浮窗 ----------
    const TOPBAR_CSS = `
      :host {
        --kd-card: var(--card, #222327);
        --kd-fg: var(--foreground, #f4f4f5);
        --kd-muted: var(--muted-foreground, #a1a1aa);
        --kd-secondary: var(--secondary, rgba(255, 255, 255, 0.08));
        --kd-border: var(--card-border, rgba(255, 255, 255, 0.14));
        --kd-primary: var(--primary, #007acc);
        --kd-success: #3fb950;
        --kd-warn: #e0a733;
        --kd-font: var(--font-family, "Google Sans Flex", system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
        display: inline-flex;
        align-items: center;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        font-family: var(--kd-font);
      }
      :host([data-theme="light"]) {
        --kd-card: var(--card, #ffffff);
        --kd-fg: var(--foreground, #1d1f21);
        --kd-muted: var(--muted-foreground, #5d676f);
        --kd-secondary: var(--secondary, rgba(0, 0, 0, 0.06));
        --kd-border: var(--card-border, rgba(0, 0, 0, 0.10));
        --kd-success: #2ea043;
        --kd-warn: #c88a12;
      }
      .tb-btn {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        min-width: 28px;
        height: 28px;
        min-height: 28px;
        padding: 0;
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--kd-fg);
        font: inherit;
        line-height: 1;
        cursor: pointer;
        user-select: none;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        transition:
          background-color 150ms cubic-bezier(0.2, 0, 0, 1),
          border-color 150ms cubic-bezier(0.2, 0, 0, 1),
          box-shadow 150ms cubic-bezier(0.2, 0, 0, 1),
          transform 90ms cubic-bezier(0.2, 0, 0, 1);
      }
      .tb-btn > * {
        pointer-events: none;
      }
      .tb-btn:hover {
        background: color-mix(in srgb, var(--kd-fg) 9%, transparent);
        border-color: color-mix(in srgb, var(--kd-fg) 14%, transparent);
      }
      .tb-btn:hover .tb-logo {
        transform: scale(1.04);
      }
      .tb-btn:active {
        transform: scale(0.93);
        background: color-mix(in srgb, var(--kd-fg) 14%, transparent);
      }
      .tb-btn.open {
        background: color-mix(in srgb, var(--kd-primary) 16%, var(--kd-card));
        border-color: color-mix(in srgb, var(--kd-primary) 46%, transparent);
      }
      .tb-btn.fallback {
        width: 30px;
        min-width: 30px;
        height: 30px;
        min-height: 30px;
        background: color-mix(in srgb, var(--kd-card) 88%, transparent);
        border-color: var(--kd-border);
        backdrop-filter: blur(10px);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
      }
      .tb-logo {
        width: 20px;
        height: 20px;
        border-radius: 5px;
        object-fit: cover;
        flex: none;
        display: block;
        transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .tb-logo.hidden,
      .tb-alert.hidden {
        display: none;
      }
      .tb-alert {
        position: absolute;
        top: 3px;
        right: 3px;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--kd-primary);
        box-shadow: 0 0 0 1.5px var(--kd-card);
        flex: none;
      }
      .tb-alert.warn {
        background: var(--kd-warn);
      }
      @media (prefers-reduced-motion: reduce) {
        .tb-btn, .tb-logo { transition-duration: 0.01ms !important; }
      }
    `;

    const FLOAT_CHROME_CSS = `
      :host {
        --kd-fw-shadow: 0 12px 32px rgba(0, 0, 0, 0.10), 0 1px 4px rgba(0, 0, 0, 0.06), 0 0 0 1px rgba(0, 0, 0, 0.05);
      }
      :host([data-theme="dark"]) {
        --kd-fw-shadow: 0 16px 44px rgba(0, 0, 0, 0.46), 0 2px 10px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      }
      .kd-fw-win {
        position: fixed;
        display: flex;
        flex-direction: column;
        border-radius: 12px;
        border: 1px solid var(--pi-card-border);
        background: var(--pi-bg);
        color: var(--pi-fg);
        box-shadow: var(--kd-fw-shadow);
        overflow: hidden;
        pointer-events: auto;
        font-family: var(--pi-font, system-ui, sans-serif);
        transform-origin: top right;
        opacity: 0;
        transform: translate3d(0, -6px, 0) scale(0.97);
        transition:
          opacity 160ms cubic-bezier(0.4, 0, 1, 1),
          transform 160ms cubic-bezier(0.4, 0, 1, 1);
      }
      .kd-fw-win[data-dock="left"] {
        transform-origin: top left;
      }
      .kd-fw-win[data-state="open"] {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
        transition:
          opacity 240ms cubic-bezier(0.22, 1, 0.36, 1),
          transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .kd-fw-win[data-state="closing"] {
        pointer-events: none;
        opacity: 0;
        transform: scale(0.985);
      }
      .kd-fw-win.is-dragging {
        transition: none !important;
        will-change: transform;
      }
      .kd-fw-win.is-snapping {
        transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1) !important;
      }
      .kd-fw-win.hidden {
        display: none !important;
      }
      .kd-fw-chrome {
        height: 34px;
        flex: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 0 8px 0 10px;
        border-bottom: 1px solid var(--pi-line);
        background: var(--pi-card);
        cursor: grab;
        user-select: none;
      }
      .kd-fw-chrome.dragging {
        cursor: grabbing;
      }
      .kd-fw-title {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        font-size: 12px;
        font-weight: 600;
        color: var(--pi-fg);
      }
      .kd-fw-grip {
        color: var(--pi-fg-muted);
        opacity: 0.65;
        flex: none;
      }
      .kd-fw-logo {
        width: 15px;
        height: 15px;
        border-radius: 3.5px;
        object-fit: cover;
        flex: none;
        display: block;
      }
      .kd-fw-actions {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex: none;
      }
      .kd-fw-btn {
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--pi-fg-muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition:
          background-color 140ms cubic-bezier(0.2, 0, 0, 1),
          color 140ms cubic-bezier(0.2, 0, 0, 1),
          transform 90ms cubic-bezier(0.2, 0, 0, 1);
      }
      .kd-fw-btn svg {
        transition: transform 200ms cubic-bezier(0.34, 1.4, 0.64, 1);
      }
      .kd-fw-btn:hover {
        background: var(--pi-hover);
        color: var(--pi-fg);
      }
      .kd-fw-btn:active {
        background: var(--pi-press);
        transform: scale(0.93);
      }
      .kd-fw-btn.on {
        color: var(--pi-primary);
        background: color-mix(in srgb, var(--pi-primary) 12%, transparent);
      }
      #kd-fw-pin-btn:not(.on) svg {
        transform: rotate(-18deg);
      }
      #kd-fw-pin-btn.on svg {
        transform: rotate(0deg);
      }
      .kd-fw-scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        position: relative;
        background: var(--pi-bg);
      }
      .kd-panel-body {
        min-height: 100%;
      }
      .kd-fw-resizer {
        position: absolute;
        z-index: 40;
        touch-action: none;
      }
      .kd-fw-resizer-w { top: 34px; bottom: 10px; left: 0; width: 6px; cursor: ew-resize; }
      .kd-fw-resizer-e { top: 34px; bottom: 10px; right: 0; width: 6px; cursor: ew-resize; }
      .kd-fw-resizer-s { left: 10px; right: 10px; bottom: 0; height: 6px; cursor: ns-resize; }
      .kd-fw-resizer-sw { left: 0; bottom: 0; width: 12px; height: 12px; cursor: nesw-resize; }
      .kd-fw-resizer-se { right: 0; bottom: 0; width: 12px; height: 12px; cursor: nwse-resize; }
      @media (prefers-reduced-motion: reduce) {
        .kd-fw-win, .kd-fw-btn, .kd-fw-btn svg { transition-duration: 0.01ms !important; }
      }
    `;

    function renderSingleTopbar(root, { fallback = false } = {}) {
      if (!root) return;
      const host = root.host;
      if (host && host.dataset.theme !== currentTheme) {
        host.dataset.theme = currentTheme;
      }
      const btn = root.getElementById('kd-tb-btn');
      if (!btn) return;
      const d = stateData;
      const nextCls = `tb-btn${floatOpen ? ' open' : ''}${fallback ? ' fallback' : ''}`;
      if (btn.className !== nextCls) btn.className = nextCls;
      const nextExp = String(floatOpen);
      if (btn.getAttribute('aria-expanded') !== nextExp) btn.setAttribute('aria-expanded', nextExp);
      const cdpConnected = Boolean(d?.cdp?.connected || window.__kupaCdpMode);
      const showAlert = Boolean(!cdpConnected && d?.cnToolkit?.updateCovered);
      const rel = d?.release || null;
      const showRelUpdate = Boolean(!showAlert && rel && (rel.hasUpdate || rel.pendingRestart));
      const nextTitle = floatOpen
        ? '收起 Kupa CN Toolkit 快捷悬浮窗'
        : showAlert
          ? 'Kupa CN Toolkit（检测到客户端升级覆盖，点击恢复）'
          : showRelUpdate
            ? rel.pendingRestart
              ? `Kupa CN Toolkit（已更新至 v${rel.installedVersion || rel.latestVersion || ''}，重启客户端生效）`
              : `Kupa CN Toolkit（发现新版本 v${rel.latestVersion || ''}，点击更新）`
            : '打开 Kupa CN Toolkit 快捷悬浮窗';
      if (btn.title !== nextTitle) btn.title = nextTitle;

      const logoEl = root.getElementById('kd-tb-logo');
      if (logoEl) {
        const logoUrl = getLogoDataUrl();
        if (logoUrl && logoEl.getAttribute('src') !== logoUrl) {
          logoEl.setAttribute('src', logoUrl);
          logoEl.src = logoUrl;
        }
        const shouldHide = !logoUrl;
        if (logoEl.classList.contains('hidden') !== shouldHide) {
          logoEl.classList.toggle('hidden', shouldHide);
        }
      }

      const alertEl = root.getElementById('kd-tb-alert');
      if (alertEl) {
        const nextAlertCls = showAlert ? 'tb-alert warn' : showRelUpdate ? 'tb-alert' : 'tb-alert hidden';
        if (alertEl.className !== nextAlertCls) alertEl.className = nextAlertCls;
      }
    }

    function renderAllTopbars() {
      const enabled = isTopbarWidgetEnabled();
      const targetDisplay = enabled ? 'inline-flex' : 'none';
      if (fallbackTopbarHost) {
        if (fallbackTopbarHost.style.display !== targetDisplay) {
          fallbackTopbarHost.style.display = targetDisplay;
        }
        if (enabled) renderSingleTopbar(fallbackTopbarRoot, { fallback: true });
      }
      for (const tInst of topbarInstances.values()) {
        if (tInst.host.style.display !== targetDisplay) {
          tInst.host.style.display = targetDisplay;
        }
        if (enabled) renderSingleTopbar(tInst.root, { fallback: false });
      }
    }

    function placeTopbarHost(toolbar, host) {
      const moreBtn = toolbar.querySelector('[data-testid="titlebar-more-actions"]');
      if (moreBtn && moreBtn.parentElement) {
        if (host.parentElement !== moreBtn.parentElement || host.nextElementSibling !== moreBtn) {
          moreBtn.parentElement.insertBefore(host, moreBtn);
        }
        return;
      }
      const innerRow = toolbar.querySelector('div[style*="no-drag"], div.flex') || toolbar;
      if (host.parentElement !== innerRow) {
        innerRow.insertBefore(host, innerRow.firstChild || null);
      }
    }

    function createTopbarTriggerHost({ fallback = false } = {}) {
      const host = document.createElement('div');
      host.setAttribute(TOPBAR_HOST_ATTR, fallback ? 'fallback' : '1');
      host.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
      host.dataset.theme = currentTheme;
      host.style.cssText = fallback
        ? 'position:fixed;top:38px;right:14px;z-index:2147482500;height:28px;display:inline-flex;align-items:center;-webkit-app-region:no-drag;app-region:no-drag;pointer-events:auto;'
        : 'position:relative;z-index:2;height:28px;display:inline-flex;align-items:center;flex:none;margin-right:4px;-webkit-app-region:no-drag;app-region:no-drag;pointer-events:auto;';
      const root = host.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent = TOPBAR_CSS;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'kd-tb-btn';
      btn.className = `tb-btn${fallback ? ' fallback' : ''}`;
      btn.setAttribute('aria-label', 'Kupa CN Toolkit');

      const logoUrl = getLogoDataUrl();
      const logoImg = document.createElement('img');
      logoImg.id = 'kd-tb-logo';
      logoImg.className = `tb-logo${logoUrl ? '' : ' hidden'}`;
      logoImg.width = 20;
      logoImg.height = 20;
      logoImg.alt = '';
      logoImg.setAttribute('aria-hidden', 'true');
      if (logoUrl) {
        logoImg.setAttribute('src', logoUrl);
        logoImg.src = logoUrl;
      }

      const alertSpan = document.createElement('span');
      alertSpan.id = 'kd-tb-alert';
      alertSpan.className = 'tb-alert hidden';
      alertSpan.setAttribute('aria-hidden', 'true');

      btn.appendChild(logoImg);
      btn.appendChild(alertSpan);

      const stopOnly = (e) => {
        e.stopPropagation();
      };
      btn.addEventListener('pointerdown', stopOnly);
      btn.addEventListener('mousedown', stopOnly);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void toggleFloatingPanel({ anchorEl: host });
      });

      root.appendChild(st);
      root.appendChild(btn);
      return { host, root };
    }

    function syncTopbarTriggers() {
      if (!isTopbarWidgetEnabled()) {
        if (fallbackTopbarHost && fallbackTopbarHost.style.display !== 'none') fallbackTopbarHost.style.display = 'none';
        for (const tInst of topbarInstances.values()) {
          if (tInst.host.style.display !== 'none') tInst.host.style.display = 'none';
        }
        return;
      }
      const toolbars = Array.from(document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]')).filter((tb) =>
        isVisible(tb)
      );
      const tbSet = new Set(toolbars);

      for (const [tb, tInst] of topbarInstances.entries()) {
        if (!tbSet.has(tb) || !tb.isConnected) {
          tInst.host.remove();
          topbarInstances.delete(tb);
        }
      }

      for (const tb of toolbars) {
        let tInst = topbarInstances.get(tb);
        if (!tInst) {
          const created = createTopbarTriggerHost({ fallback: false });
          tInst = { host: created.host, root: created.root };
          topbarInstances.set(tb, tInst);
        }
        placeTopbarHost(tb, tInst.host);
      }

      if (toolbars.length > 0) {
        if (fallbackTopbarHost) {
          fallbackTopbarHost.remove();
          fallbackTopbarHost = null;
          fallbackTopbarRoot = null;
        }
      } else {
        if (!fallbackTopbarHost || !fallbackTopbarHost.isConnected) {
          const created = createTopbarTriggerHost({ fallback: true });
          fallbackTopbarHost = created.host;
          fallbackTopbarRoot = created.root;
          (document.body || document.documentElement).appendChild(fallbackTopbarHost);
        }
      }
      renderAllTopbars();
    }

    async function loadState({ force = false } = {}) {
      if (pollInFlight && !force) return;
      pollInFlight = true;
      lastFetchAt = Date.now();
      try {
        const data = await bridgeCall('state', {
          etag: force ? '' : stateEtag,
          force: Boolean(force),
        });
        pluginDisabled = false;
        stateLoadedOnce = true;
        if (!data.unchanged) {
          stateEtag = data.etag || '';
          syncServerThoughtPrefs(data);
          stateData = data;
          syncTopbarTriggers();
          applyThoughtAutoTranslateState();
        }
      } catch (err) {
        if (err.disabled) {
          pluginDisabled = true;
          closeFloatingPanel();
          renderAllTopbars();
          applyThoughtAutoTranslateState();
        }
      } finally {
        pollInFlight = false;
      }
    }

    function clampFloatGeo(anchorEl) {
      const vw = Math.max(240, window.innerWidth || 1280);
      const vh = Math.max(260, window.innerHeight || 800);
      const margin = vw < 380 ? 8 : 10;
      const maxW = Math.max(220, vw - margin * 2);
      const minW = Math.min(340, maxW);
      const w = Math.max(minW, Math.min(floatGeo.width || 404, Math.min(640, maxW)));
      const maxH = Math.max(240, vh - 46);
      const minH = Math.min(320, maxH);
      const h = Math.max(minH, Math.min(floatGeo.height || 580, maxH));

      let top = floatGeo.top;
      if (!Number.isFinite(top)) {
        const anchorRect = anchorEl && anchorEl.isConnected ? anchorEl.getBoundingClientRect() : null;
        top = anchorRect && anchorRect.bottom >= 36 && anchorRect.bottom <= 110 ? Math.round(anchorRect.bottom + 8) : 74;
      }
      top = Math.max(38, Math.min(Math.round(top), Math.max(38, vh - Math.min(h, 120))));
      const clampedH = Math.min(h, Math.max(minH, vh - top - 12));

      let left;
      const maxLeft = Math.max(margin, vw - w - margin);
      if (floatGeo.dock === 'right') {
        left = maxLeft;
      } else if (floatGeo.dock === 'left') {
        left = margin;
      } else {
        const rawLeft = Number.isFinite(floatGeo.left) ? floatGeo.left : maxLeft;
        left = Math.max(margin, Math.min(Math.round(rawLeft), maxLeft));
      }

      floatGeo.width = Math.round(w);
      floatGeo.height = Math.round(clampedH);
      floatGeo.left = Math.round(left);
      floatGeo.top = Math.round(top);
    }

    function applyFloatGeo(anchorEl = floatLastAnchor, { animateFlip = false } = {}) {
      if (!floatRoot) return;
      const win = floatRoot.getElementById('kd-fw-win');
      const bodyEl = floatRoot.getElementById('kd-fw-panel-body');
      const pinBtn = floatRoot.getElementById('kd-fw-pin-btn');
      if (!win) return;

      const prevLeft = floatGeo.left;
      const prevTop = floatGeo.top;
      clampFloatGeo(anchorEl);
      win.style.left = `${floatGeo.left}px`;
      win.style.top = `${floatGeo.top}px`;
      win.style.width = `${floatGeo.width}px`;
      win.style.height = `${floatGeo.height}px`;
      win.setAttribute('data-dock', floatGeo.dock);

      if (
        animateFlip &&
        !prefersReducedMotion() &&
        Number.isFinite(prevLeft) &&
        Number.isFinite(prevTop) &&
        (prevLeft !== floatGeo.left || prevTop !== floatGeo.top)
      ) {
        clearTimeout(floatSnapTimer);
        win.classList.remove('is-snapping');
        const dx = prevLeft - floatGeo.left;
        const dy = prevTop - floatGeo.top;
        win.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        void win.offsetWidth;
        win.classList.add('is-snapping');
        win.style.transform = '';
        floatSnapTimer = setTimeout(() => {
          win.classList.remove('is-snapping');
        }, 280);
      }

      if (bodyEl) {
        bodyEl.classList.toggle('kd-narrow', floatGeo.width <= 380);
      }
      if (pinBtn) {
        pinBtn.classList.toggle('on', Boolean(floatGeo.pinned));
        pinBtn.setAttribute('aria-pressed', String(Boolean(floatGeo.pinned)));
        pinBtn.title = floatGeo.pinned ? '已固定（点击外部不自动收起）' : '未固定（点击外部自动收起）';
      }
    }

    function bindFloatingWindowEvents(root, win) {
      const chrome = root.getElementById('kd-fw-chrome');
      let dragState = null;
      let pendingFrame = null;
      let latestPointer = null;

      chrome.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
        e.preventDefault();
        // 中途抓起正在磁吸回弹的窗口：立刻打断回弹、切换为自由拖动并从当前渲染坐标丝滑接管
        if (win.classList.contains('is-snapping')) {
          clearTimeout(floatSnapTimer);
          const curRect = typeof win.getBoundingClientRect === 'function' ? win.getBoundingClientRect() : null;
          win.classList.remove('is-snapping');
          win.style.transform = '';
          floatGeo.dock = 'float';
          if (curRect && Number.isFinite(curRect.left) && Number.isFinite(curRect.top)) {
            floatGeo.left = Math.round(curRect.left);
            floatGeo.top = Math.round(curRect.top);
            win.style.left = `${floatGeo.left}px`;
            win.style.top = `${floatGeo.top}px`;
          }
        } else {
          floatGeo.dock = 'float';
        }
        if (e.pointerId !== undefined && typeof chrome.setPointerCapture === 'function') {
          try {
            chrome.setPointerCapture(e.pointerId);
          } catch (_e) {}
        }
        applyFloatGeo();
        dragState = {
          kind: 'drag',
          startX: e.clientX,
          startY: e.clientY,
          origLeft: floatGeo.left,
          origTop: floatGeo.top,
          curLeft: floatGeo.left,
          curTop: floatGeo.top,
          width: floatGeo.width,
          height: floatGeo.height,
        };
        chrome.classList.add('dragging');
        win.classList.add('is-dragging');
      });

      chrome.addEventListener('dblclick', (e) => {
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
        snapFloatingRight();
      });

      root.addEventListener('pointerdown', (e) => {
        const resizer = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-fw-resize]') : null;
        if (!resizer) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.pointerId !== undefined && typeof resizer.setPointerCapture === 'function') {
          try {
            resizer.setPointerCapture(e.pointerId);
          } catch (_e) {}
        }
        applyFloatGeo();
        dragState = {
          kind: 'resize',
          edge: resizer.getAttribute('data-fw-resize'),
          startX: e.clientX,
          startY: e.clientY,
          origLeft: floatGeo.left,
          origTop: floatGeo.top,
          origW: floatGeo.width,
          origH: floatGeo.height,
        };
        win.classList.add('is-dragging');
      });

      const applyPendingMove = () => {
        pendingFrame = null;
        if (!dragState || !latestPointer) return;
        const vw = Math.max(360, window.innerWidth || 1280);
        const vh = Math.max(360, window.innerHeight || 800);
        const dx = latestPointer.x - dragState.startX;
        const dy = latestPointer.y - dragState.startY;
        if (dragState.kind === 'drag') {
          const clampedLeft = Math.max(10, Math.min(Math.round(dragState.origLeft + dx), vw - dragState.width - 10));
          const clampedTop = Math.max(38, Math.min(Math.round(dragState.origTop + dy), Math.max(38, vh - 100)));
          dragState.curLeft = clampedLeft;
          dragState.curTop = clampedTop;
          // 拖拽过程 100% 走 GPU transform 合成，零回流零卡顿
          win.style.transform = `translate3d(${clampedLeft - dragState.origLeft}px, ${clampedTop - dragState.origTop}px, 0)`;
        } else {
          const edge = dragState.edge;
          let nextW = dragState.origW;
          let nextH = dragState.origH;
          let nextLeft = dragState.origLeft;
          if (edge.includes('w')) {
            const rawW = dragState.origW - dx;
            const maxW = Math.min(640, dragState.origLeft + dragState.origW - 10);
            nextW = Math.max(340, Math.min(Math.round(rawW), maxW));
            nextLeft = dragState.origLeft + (dragState.origW - nextW);
          } else if (edge.includes('e')) {
            const maxW = Math.min(640, vw - dragState.origLeft - 10);
            nextW = Math.max(340, Math.min(Math.round(dragState.origW + dx), maxW));
            if (floatGeo.dock === 'right') floatGeo.dock = 'float';
          }
          if (edge.includes('s')) {
            const maxH = Math.max(320, vh - dragState.origTop - 12);
            nextH = Math.max(320, Math.min(Math.round(dragState.origH + dy), maxH));
          }
          floatGeo.width = nextW;
          floatGeo.height = nextH;
          floatGeo.left = nextLeft;
          applyFloatGeo();
        }
      };

      const movePointer = (e) => {
        if (!dragState) return;
        latestPointer = { x: e.clientX, y: e.clientY };
        if (typeof requestAnimationFrame === 'function') {
          if (!pendingFrame) pendingFrame = requestAnimationFrame(applyPendingMove);
        } else {
          applyPendingMove();
        }
      };
      window.addEventListener('pointermove', movePointer);

      const finishPointer = () => {
        if (!dragState) return;
        if (pendingFrame && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = null;
          applyPendingMove();
        }
        const vw = Math.max(360, window.innerWidth || 1280);
        let didSnap = false;
        if (dragState.kind === 'drag') {
          chrome.classList.remove('dragging');
          win.style.transform = '';
          floatGeo.left = dragState.curLeft;
          floatGeo.top = dragState.curTop;
          if (floatGeo.left <= 24) {
            floatGeo.dock = 'left';
            didSnap = true;
          } else if (vw - (floatGeo.left + floatGeo.width) <= 24) {
            floatGeo.dock = 'right';
            didSnap = true;
          } else {
            floatGeo.dock = 'float';
          }
        }
        win.classList.remove('is-dragging');
        dragState = null;
        latestPointer = null;
        applyFloatGeo(floatLastAnchor, { animateFlip: didSnap });
        saveFloatGeo();
      };
      window.addEventListener('pointerup', finishPointer);
      window.addEventListener('pointercancel', finishPointer);
      window.addEventListener('blur', finishPointer);

      win.addEventListener('click', (e) => {
        const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-fw-act]') : null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const act = btn.getAttribute('data-fw-act');
        if (act === 'close') {
          closeFloatingPanel();
        } else if (act === 'toggle-pin') {
          floatGeo.pinned = !floatGeo.pinned;
          applyFloatGeo();
          saveFloatGeo();
        } else if (act === 'snap-right') {
          snapFloatingRight();
        }
      });

      return () => {
        if (pendingFrame && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = null;
        }
        dragState = null;
        latestPointer = null;
        chrome.classList.remove('dragging');
        win.classList.remove('is-dragging', 'is-snapping');
        window.removeEventListener('pointermove', movePointer);
        window.removeEventListener('pointerup', finishPointer);
        window.removeEventListener('pointercancel', finishPointer);
        window.removeEventListener('blur', finishPointer);
      };
    }

    function snapFloatingRight() {
      floatGeo.dock = 'right';
      floatGeo.top = null;
      applyFloatGeo(floatLastAnchor, { animateFlip: true });
      saveFloatGeo();
    }

    async function loadFloatPanelAssets() {
      if (floatAssetsCache) return floatAssetsCache;
      if (floatAssetsPromise) return floatAssetsPromise;
      floatAssetsPromise = bridgeCall('panel.assets', {})
        .then((res) => {
          floatAssetsCache = res;
          if (res?.logoDataUrl) renderAllTopbars();
          return res;
        })
        .finally(() => {
          floatAssetsPromise = null;
        });
      return floatAssetsPromise;
    }

    let floatPanelCtrlVersion = '';
    async function ensureFloatingWindow(initialView = 'main') {
      const latestCtrlVer = String(window.__kupadeskMountPanelVersion || '');
      if (floatHost && floatHost.isConnected && floatPanelCtrl && floatPanelCtrlVersion === latestCtrlVer) {
        return floatPanelCtrl;
      }
      if (floatPanelCtrlVersion !== latestCtrlVer) {
        floatAssetsCache = null;
      }
      const assets = await loadFloatPanelAssets();
      if (!assets || typeof assets.bodyHtml !== 'string' || typeof assets.css !== 'string') {
        throw new Error('面板静态资源缺失');
      }
      if (typeof window.__kupadeskMountPanel !== 'function') {
        throw new Error('面板控制器未就绪');
      }

      if (typeof floatWindowCleanup === 'function') {
        try { floatWindowCleanup(); } catch (_e) {}
        floatWindowCleanup = null;
      }
      if (floatHost && floatHost.isConnected) {
        if (floatPanelCtrl && typeof floatPanelCtrl.destroy === 'function') {
          try { floatPanelCtrl.destroy(); } catch (_e) {}
        }
        floatHost.remove();
      }

      floatHost = document.createElement('div');
      floatHost.id = FLOAT_HOST_ID;
      floatHost.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
      floatHost.dataset.theme = currentTheme;
      floatHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147482900;';
      (document.body || document.documentElement).appendChild(floatHost);

      floatRoot = floatHost.attachShadow({ mode: 'open' });
      const panelStyle = document.createElement('style');
      panelStyle.textContent = assets.css;
      const chromeStyle = document.createElement('style');
      chromeStyle.textContent = FLOAT_CHROME_CSS;

      const win = document.createElement('section');
      win.id = 'kd-fw-win';
      win.className = 'kd-fw-win hidden';
      win.setAttribute('role', 'dialog');
      win.setAttribute('aria-label', 'Kupa CN Toolkit 控制面板');
      const logoUrl = getLogoDataUrl();
      const fwLogoHtml = logoUrl
        ? `<img class="kd-fw-logo" id="kd-fw-logo" src="${esc(logoUrl)}" width="15" height="15" alt="" aria-hidden="true">`
        : '';
      win.innerHTML = `
        <div class="kd-fw-chrome" id="kd-fw-chrome" title="拖动移动位置 · 靠左右边自动吸附 · 双击右侧贴边复位">
          <div class="kd-fw-title">
            <svg class="kd-fw-grip" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="4" r="1.2"/><circle cx="11" cy="4" r="1.2"/>
              <circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/>
              <circle cx="5" cy="12" r="1.2"/><circle cx="11" cy="12" r="1.2"/>
            </svg>
            ${fwLogoHtml}
            <span>Kupa CN Toolkit</span>
          </div>
          <div class="kd-fw-actions">
            <button type="button" class="kd-fw-btn" id="kd-fw-snap-btn" data-fw-act="snap-right" title="右侧贴边复位">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2.5" y="2.5" width="11" height="11" rx="2"/>
                <path d="M9.5 2.5v11"/>
              </svg>
            </button>
            <button type="button" class="kd-fw-btn on" id="kd-fw-pin-btn" data-fw-act="toggle-pin" aria-pressed="true" title="已固定（点击外部不自动收起）">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M5.5 2.5h5l-.8 4 1.8 1.8V9.5H8.6v3.7l-.6.8-.6-.8V9.5H4.5V8.3l1.8-1.8z"/>
              </svg>
            </button>
            <button type="button" class="kd-fw-btn" id="kd-fw-close-btn" data-fw-act="close" title="关闭悬浮窗 (Esc)">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
                <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="kd-fw-scroll" id="kd-fw-scroll">
          <div class="kd-panel-body kd-embedded" id="kd-fw-panel-body"></div>
        </div>
        <div class="kd-fw-resizer kd-fw-resizer-w" data-fw-resize="w" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-e" data-fw-resize="e" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-s" data-fw-resize="s" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-sw" data-fw-resize="sw" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-se" data-fw-resize="se" aria-hidden="true"></div>
      `;

      const bodyEl = win.querySelector('#kd-fw-panel-body');
      const scrollEl = win.querySelector('#kd-fw-scroll');
      bodyEl.innerHTML = assets.bodyHtml;

      const toastEl = win.querySelector('#toast');
      if (toastEl) {
        win.appendChild(toastEl);
      }

      floatRoot.appendChild(panelStyle);
      floatRoot.appendChild(chromeStyle);
      floatRoot.appendChild(win);
      floatWindowCleanup = bindFloatingWindowEvents(floatRoot, win);

      const floatBridgeCall = async (action, payload) => {
        try {
          const res = await bridgeCall(action, payload);
          if (action === 'cn.models') {
            const baseModels = Array.isArray(res?.models) ? res.models : [];
            const hasAccount = baseModels.some((m) => m && m.group === 'account');
            if (!hasAccount) {
              try {
                const localModels = await listRendererTranslationModels();
                if (Array.isArray(localModels) && localModels.length > 0) {
                  const merged = [];
                  const seen = new Set();
                  for (const m of [...baseModels, ...localModels]) {
                    if (!m || !m.id || seen.has(m.id)) continue;
                    seen.add(m.id);
                    merged.push(m);
                  }
                  return { ...(res && typeof res === 'object' ? res : {}), models: merged };
                }
              } catch (_e) {}
            }
          }
          return res;
        } catch (err) {
          if (err && err.disabled) {
            pluginDisabled = true;
            closeFloatingPanel();
            renderAllTopbars();
            applyThoughtAutoTranslateState();
          }
          throw err;
        }
      };

      const detectActiveConversationId = () => {
        const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
        try {
          const fromUrl = (window.location?.pathname || '') + ' ' + (window.location?.search || '') + ' ' + (window.location?.hash || '');
          const um = fromUrl.match(uuidRe);
          if (um) return um[0];
          const el = document.querySelector('[data-conversation-id], [data-cascade-id], [data-chat-id]');
          const attr = el?.getAttribute?.('data-conversation-id') || el?.getAttribute?.('data-cascade-id') || el?.getAttribute?.('data-chat-id') || '';
          const am = attr.match(uuidRe);
          if (am) return am[0];
        } catch {}
        return '';
      };

      floatPanelCtrl = window.__kupadeskMountPanel({
        root: floatRoot,
        themeEl: floatHost,
        scrollEl,
        embedded: true,
        initialTheme: currentTheme,
        invoke: floatBridgeCall,
        isVisible: () => floatOpen,
        getConversationId: detectActiveConversationId,
        onStateUpdate: (nextData) => {
          if (!nextData || nextData.unchanged) return;
          stateEtag = nextData.etag || stateEtag;
          syncServerThoughtPrefs(nextData);
          stateData = nextData;
          renderAllTopbars();
          applyThoughtAutoTranslateState();
        },
      });
      floatPanelCtrlVersion = latestCtrlVer;
      return floatPanelCtrl;
    }

    function closeFloatingPanel() {
      floatDesiredOpen = false;
      if (!floatOpen) return;
      floatOpen = false;
      clearTimeout(floatCloseTimer);
      if (floatPanelCtrl && typeof floatPanelCtrl.resetTransients === 'function') {
        floatPanelCtrl.resetTransients();
      } else if (floatPanelCtrl && typeof floatPanelCtrl.closeOpenDropdowns === 'function') {
        floatPanelCtrl.closeOpenDropdowns();
      }
      if (floatRoot) {
        const win = floatRoot.getElementById('kd-fw-win');
        if (win) {
          win.setAttribute('data-state', 'closing');
          if (prefersReducedMotion()) {
            win.classList.add('hidden');
            win.setAttribute('data-state', 'closed');
          } else {
            floatCloseTimer = setTimeout(() => {
              if (!floatOpen) {
                win.classList.add('hidden');
                win.setAttribute('data-state', 'closed');
              }
            }, 175);
          }
        }
      }
      renderAllTopbars();
    }

    async function openFloatingPanel({ anchorEl = null } = {}) {
      floatDesiredOpen = true;
      if (anchorEl) floatLastAnchor = anchorEl;
      if (floatOpeningPromise) return floatOpeningPromise;
      floatOpeningPromise = (async () => {
        try {
          const ctrl = await ensureFloatingWindow();
          if (!floatDesiredOpen) {
            return false;
          }
          clearTimeout(floatCloseTimer);
          floatOpen = true;
          const win = floatRoot?.getElementById('kd-fw-win');
          if (win) {
            win.classList.remove('hidden');
            applyFloatGeo(anchorEl || floatLastAnchor);
            if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
              win.setAttribute('data-state', 'open');
            } else {
              requestAnimationFrame(() => {
                if (floatOpen) win.setAttribute('data-state', 'open');
              });
            }
          }
          renderAllTopbars();
          if (ctrl && typeof ctrl.reload === 'function') {
            void ctrl.reload(true);
          }
          return true;
        } catch (err) {
          floatDesiredOpen = false;
          showToast(err?.message || '打开 Kupa CN Toolkit 快捷悬浮窗失败', 'error');
          return false;
        } finally {
          floatOpeningPromise = null;
        }
      })();
      return floatOpeningPromise;
    }

    async function toggleFloatingPanel(opts = {}) {
      if (floatOpeningPromise) {
        floatDesiredOpen = !floatDesiredOpen;
        await floatOpeningPromise;
        if (!floatDesiredOpen && floatOpen) {
          closeFloatingPanel();
        } else if (floatDesiredOpen && !floatOpen) {
          await openFloatingPanel(opts);
        }
        return;
      }
      if (floatOpen) {
        closeFloatingPanel();
        return;
      }
      await openFloatingPanel(opts);
    }

    // ---------- 本地 Language Server 只读观测器（零改写、零阻塞，仅为思考译中捕获 CSRF 与模型列表） ----------
    function extractHeaderCI(headers, targetName) {
      if (!headers) return '';
      const lower = targetName.toLowerCase();
      try {
        if (typeof headers.get === 'function') {
          return String(headers.get(targetName) || headers.get(lower) || '').trim();
        }
        if (Array.isArray(headers)) {
          for (const pair of headers) {
            if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === lower) {
              return String(pair[1] || '').trim();
            }
          }
          return '';
        }
        if (typeof headers === 'object') {
          for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === lower) return String(headers[k] || '').trim();
          }
        }
      } catch (_e) {}
      return '';
    }

    function isTrustedLoopbackOrigin(origin) {
      return typeof origin === 'string' && TRUSTED_LOOPBACK_ORIGIN_RE.test(origin.trim());
    }

    function getHostLoopbackOrigin() {
      try {
        const locOrigin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
        if (isTrustedLoopbackOrigin(locOrigin)) return locOrigin;
      } catch (_e) {}
      return '';
    }

    function bindCsrfTokenToOrigin(origin, token) {
      const tk = String(token || '').trim();
      const orig = String(origin || '').trim();
      if (!tk || !isTrustedLoopbackOrigin(orig)) return;
      lsRpcEnv.tokensByOrigin.set(orig, tk);
      if (!lsRpcEnv.origin || lsRpcEnv.origin === orig) {
        lsRpcEnv.csrfToken = tk;
      }
    }

    function resolveRendererCsrfToken(targetOrigin = '') {
      const desiredOrigin = String(targetOrigin || lsRpcEnv.origin || getHostLoopbackOrigin() || '').trim();
      if (desiredOrigin) {
        if (!isTrustedLoopbackOrigin(desiredOrigin)) return '';
        const bound = lsRpcEnv.tokensByOrigin.get(desiredOrigin);
        if (bound) return bound;
        // 仅当目标就是当前同源宿主时，才允许回退读取页面全局配置或 localStorage 中的会话令牌
        const hostOrigin = getHostLoopbackOrigin();
        if (hostOrigin && desiredOrigin !== hostOrigin) {
          return '';
        }
      }
      if (lsRpcEnv.csrfToken && (!desiredOrigin || !lsRpcEnv.origin || lsRpcEnv.origin === desiredOrigin)) {
        return lsRpcEnv.csrfToken;
      }
      try {
        const cfgToken = typeof window !== 'undefined' ? window.__APP_CONFIG__?.csrfToken : '';
        if (typeof cfgToken === 'string' && cfgToken.trim()) {
          const hostOrigin = getHostLoopbackOrigin();
          if (hostOrigin) bindCsrfTokenToOrigin(hostOrigin, cfgToken);
          else lsRpcEnv.csrfToken = cfgToken.trim();
          return cfgToken.trim();
        }
      } catch (_e) {}
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        const stored = ls && typeof ls.getItem === 'function' ? ls.getItem('agy_session_csrf_token') : '';
        if (typeof stored === 'string' && stored.trim()) {
          const hostOrigin = getHostLoopbackOrigin();
          if (hostOrigin) bindCsrfTokenToOrigin(hostOrigin, stored);
          else lsRpcEnv.csrfToken = stored.trim();
          return stored.trim();
        }
      } catch (_e) {}
      return '';
    }

    function captureLsRpcMeta(rawUrl, input, init) {
      try {
        let parsedOrigin = '';
        if (rawUrl) {
          const base = getHostLoopbackOrigin() || undefined;
          const u = new URL(rawUrl, base);
          if (!isTrustedLoopbackOrigin(u.origin)) {
            return;
          }
          parsedOrigin = u.origin;
        }
        const hdrSources = [init && init.headers, input && typeof input === 'object' ? input.headers : null];
        let capturedCsrf = '';
        for (const hs of hdrSources) {
          if (!hs) continue;
          const csrf = extractHeaderCI(hs, 'x-codeium-csrf-token');
          if (csrf) capturedCsrf = csrf;
          const ct = extractHeaderCI(hs, 'content-type').toLowerCase();
          if (ct.includes('grpc-web')) lsRpcEnv.useGrpcWeb = true;
        }
        // 仅在捕获到合法本地 loopback 源且（含 CSRF 令牌或与当前宿主同源）时才采信该源，避免被无关本地预览接口劫持
        const hostOrigin = getHostLoopbackOrigin();
        if (parsedOrigin && (capturedCsrf || (hostOrigin && parsedOrigin === hostOrigin))) {
          lsRpcEnv.origin = parsedOrigin;
          if (capturedCsrf) {
            bindCsrfTokenToOrigin(parsedOrigin, capturedCsrf);
          }
        }
        if (init && typeof init.body === 'string' && init.body.includes('requestedModel')) {
          const parsed = JSON.parse(init.body);
          const m =
            parsed?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
            parsed?.request?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
            '';
          if (typeof m === 'string' && m.trim()) lsRpcEnv.lastModel = m.trim();
        }
      } catch (_e) {}
    }

    function installLsRpcObserver() {
      if (window.__kupadeskLsObserverInstalled) return;
      window.__kupadeskLsObserverInstalled = true;

      if (typeof WebSocket === 'function' && WebSocket.prototype && typeof WebSocket.prototype.send === 'function') {
        const origWsSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function observedKupaWsSend(data) {
          try {
            const wsUrl = String(this && this.url ? this.url : '');
            if (
              typeof data === 'string' &&
              WS_ENDPOINT_RE.test(wsUrl) &&
              (data.includes('x-codeium-csrf-token') || data.includes('requestedModel'))
            ) {
              const parsed = JSON.parse(data);
              if (parsed && typeof parsed === 'object') {
                if (!lsRpcEnv.csrfToken && parsed.headers && typeof parsed.headers === 'object') {
                  const rawTk = parsed.headers['x-codeium-csrf-token'] ?? parsed.headers['X-Codeium-Csrf-Token'];
                  const tk = Array.isArray(rawTk) ? rawTk[0] : rawTk;
                  if (typeof tk === 'string' && tk.trim()) {
                    lsRpcEnv.csrfToken = tk.trim();
                  }
                }
                const wsModel =
                  parsed.payload?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
                  parsed.payload?.request?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
                  '';
                if (typeof wsModel === 'string' && wsModel.trim()) {
                  lsRpcEnv.lastModel = wsModel.trim();
                }
              }
            }
          } catch (_e) {}
          return origWsSend.call(this, data);
        };
      }

      const fetchTarget =
        typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
          ? globalThis.fetch
          : typeof window.fetch === 'function'
          ? window.fetch
          : null;
      if (fetchTarget) {
        const origFetch = fetchTarget.bind(typeof globalThis !== 'undefined' ? globalThis : window);
        lsRpcEnv.origFetch = origFetch;
        const observedKupaFetch = function observedKupaFetch(input, init) {
          try {
            const rawUrl =
              typeof input === 'string'
                ? input
                : input && typeof input === 'object' && typeof input.url === 'string'
                ? input.url
                : '';
            if (rawUrl && LS_ANY_HTTP_RE.test(rawUrl)) {
              captureLsRpcMeta(rawUrl, input, init);
            }
          } catch (_e) {}
          return origFetch(input, init);
        };
        window.fetch = observedKupaFetch;
        if (typeof globalThis !== 'undefined') {
          globalThis.fetch = observedKupaFetch;
        }
      }
    }

    installLsRpcObserver();

    function syncUi() {
      detectTheme();
      syncTopbarTriggers();
      const curComposer = document.querySelector('[data-testid="agent-input-box"]') || null;
      if (curComposer !== lastComposerRef) {
        lastComposerRef = curComposer;
        stateEtag = '';
        if (curComposer) {
          void loadState({ force: true });
        }
      } else if (!stateData && (topbarInstances.size > 0 || fallbackTopbarHost)) {
        void loadState({ force: true });
      }
      if (floatOpen) applyFloatGeo();
    }

    function scheduleSync() {
      if (syncScheduled) return;
      syncScheduled = true;
      requestAnimationFrame(() => {
        syncScheduled = false;
        syncUi();
      });
    }

    function isOwnNode(target) {
      if (!target) return false;
      if (themeProbeEl && (target === themeProbeEl || (themeProbeEl.contains && themeProbeEl.contains(target)))) {
        return true;
      }
      if (
        target.getAttribute &&
        (target.getAttribute(THEME_PROBE_ATTR) === '1' ||
          target.getAttribute('data-kd-thought-trans') === '1' ||
          target.getAttribute('data-kd-thought-ctrl') === '1' ||
          target.getAttribute('data-kd-thought-menu') === '1' ||
          target.getAttribute('data-kupa-prompt-ghost') === '1')
      ) {
        return true;
      }
      if (
        target.closest &&
        target.closest('[data-kd-thought-trans="1"], [data-kd-thought-ctrl="1"], [data-kd-thought-menu="1"], [data-kupa-prompt-ghost="1"]')
      ) {
        return true;
      }
      if (toastHost && (target === toastHost || toastHost.contains(target))) return true;
      if (floatHost && (target === floatHost || floatHost.contains(target))) return true;
      if (target.getAttribute && target.getAttribute(TOPBAR_HOST_ATTR)) return true;
      if (target.closest && target.closest(`[${TOPBAR_HOST_ATTR}]`)) return true;
      if (fallbackTopbarHost && (target === fallbackTopbarHost || fallbackTopbarHost.contains(target))) return true;
      for (const tInst of topbarInstances.values()) {
        if (target === tInst.host || tInst.host.contains(target)) return true;
      }
      return false;
    }

    // ---------- 思考内容「按需展开自动译中」（支持内置大模型极速并发流式 & 自选模型 & 免费网页翻译） ----------
    const THOUGHT_STYLE_ID = 'kd-thought-translate-style';
    const THOUGHT_ATTR = 'data-kd-thought-trans';
    const THOUGHT_CTRL_ATTR = 'data-kd-thought-ctrl';
    const THOUGHT_MENU_ATTR = 'data-kd-thought-menu';
    const THOUGHT_ORIG_HIDDEN_CLS = 'kd-thought-orig-hidden';
    const LOCALIZATION_SKIP_ATTR = 'data-ag-localization-skip';
    const THOUGHT_PREFS_STORAGE_KEY = 'kd_thought_prefs_v1';
    const THOUGHT_LABEL_RE = /^(Thought\s+for\s+\S+|Thought\s+Process|Thinking(?:\s+for\s+\S+|\s*\.{1,3}|\s*…)?|思考了\s*\S+|已思考\s*\S+|思考过程|思维过程|正在思考|思考中)/i;
    const THOUGHT_STREAMING_RE = /^(?:Thinking(?:\s*\.{1,3}|\s*…|\s+for\s+\S.*)?$|正在思考|思考中|已思考\s*\S)/i;
    const BUILTIN_FAST_TRANSLATE_MODELS = [
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', label: 'Gemini 2.5 Flash (极速)' },
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite (超极速)' },
    ];
    const THOUGHT_BLOCK_CACHE_MAX = 500;
    const thoughtBlockCache = new Map();
    const thoughtPanelStates = typeof WeakMap === 'function' ? new WeakMap() : null;
    const activeThoughtScrolls = new Set();
    let thoughtScanTimer = null;
    let lastThoughtScopeKey = '';
    let activeThoughtMenuEl = null;
    let activeThoughtMenuAnchor = null;

    function readLocalThoughtPrefs() {
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        if (!ls || typeof ls.getItem !== 'function') return {};
        const raw = ls.getItem(THOUGHT_PREFS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_e) {
        return {};
      }
    }

    function writeLocalThoughtPrefs(next) {
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        if (!ls || typeof ls.setItem !== 'function') return;
        ls.setItem(THOUGHT_PREFS_STORAGE_KEY, JSON.stringify(next || {}));
      } catch (_e) {}
    }

    let thoughtPrefOverrides = readLocalThoughtPrefs();
    let activeThoughtPrefSaves = 0;

    function syncServerThoughtPrefs(nextData) {
      if (activeThoughtPrefSaves > 0) return;
      const s = nextData?.cnToolkit?.state;
      if (!s || typeof s !== 'object') return;
      const next = { ...thoughtPrefOverrides };
      let changedLocal = false;
      if (typeof s.thoughtTranslateEngine === 'string' && s.thoughtTranslateEngine !== next.engine) {
        next.engine = s.thoughtTranslateEngine;
        changedLocal = true;
      }
      const srvModelId =
        typeof s.thoughtTranslateModelId === 'string' && s.thoughtTranslateModelId.trim()
          ? s.thoughtTranslateModelId.trim()
          : s.thoughtTranslateModel === 'current'
          ? 'current'
          : undefined;
      if (srvModelId !== undefined && srvModelId !== next.modelId) {
        next.modelId = srvModelId;
        changedLocal = true;
      }
      if (typeof s.autoTranslateThinking === 'boolean' && s.autoTranslateThinking !== next.autoTranslateThinking) {
        next.autoTranslateThinking = s.autoTranslateThinking;
        changedLocal = true;
      }
      if (typeof s.thoughtTranslateTrigger === 'string' && s.thoughtTranslateTrigger !== next.trigger) {
        next.trigger = s.thoughtTranslateTrigger;
        changedLocal = true;
      }
      thoughtPrefOverrides = next;
      if (changedLocal) writeLocalThoughtPrefs(next);
    }

    function getThoughtTranslateEngine() {
      const raw = thoughtPrefOverrides.engine || stateData?.cnToolkit?.state?.thoughtTranslateEngine;
      return raw === 'google' ? 'google' : 'model';
    }

    function getThoughtTranslateModelId() {
      const ov = String(thoughtPrefOverrides.modelId || '').trim();
      if (ov === 'auto' || ov === 'current' || /^MODEL_[A-Z0-9_]{2,80}$/.test(ov)) return ov;
      const s = stateData?.cnToolkit?.state;
      const srvId = String(s?.thoughtTranslateModelId || '').trim();
      if (srvId === 'auto' || srvId === 'current' || /^MODEL_[A-Z0-9_]{2,80}$/.test(srvId)) return srvId;
      if (s?.thoughtTranslateModel === 'current') return 'current';
      return 'auto';
    }

    function getThoughtTranslateTrigger() {
      return 'auto-expanded';
    }

    function getThoughtCacheScope(engine = getThoughtTranslateEngine()) {
      if (engine === 'google') return 'google';
      const mid = getThoughtTranslateModelId();
      if (mid === 'current') return `model:${lsRpcEnv.lastModel || 'current'}`;
      return `model:${mid || 'auto'}`;
    }

    function saveThoughtPref(patch) {
      const next = { ...thoughtPrefOverrides };
      if (patch.thoughtTranslateEngine === 'model' || patch.thoughtTranslateEngine === 'google') {
        next.engine = patch.thoughtTranslateEngine;
      }
      if (typeof patch.thoughtTranslateModelId === 'string' && patch.thoughtTranslateModelId.trim()) {
        next.modelId = patch.thoughtTranslateModelId.trim();
      }
      if (
        patch.thoughtTranslateTrigger === 'manual-expand' ||
        patch.thoughtTranslateTrigger === 'auto-expanded'
      ) {
        next.trigger = patch.thoughtTranslateTrigger;
      }
      thoughtPrefOverrides = next;
      writeLocalThoughtPrefs(next);
      applyThoughtAutoTranslateState();
      activeThoughtPrefSaves += 1;
      void bridgeCall('cn.settings', patch)
        .then((res) => {
          if (res && typeof res === 'object' && !res.unchanged) {
            stateEtag = res.etag || stateEtag;
            stateData = res;
            renderAllTopbars();
          }
          if (floatOpen && floatPanelCtrl && typeof floatPanelCtrl.reload === 'function') {
            void floatPanelCtrl.reload(true);
          }
        })
        .catch(() => {})
        .finally(() => {
          activeThoughtPrefSaves = Math.max(0, activeThoughtPrefSaves - 1);
        });
    }

    function getCachedThoughtBlock(text, engine = getThoughtTranslateEngine(), scopeOverride = '') {
      const scope = scopeOverride || getThoughtCacheScope(engine);
      const key = `${scope}:${text}`;
      if (!thoughtBlockCache.has(key)) return null;
      const val = thoughtBlockCache.get(key);
      thoughtBlockCache.delete(key);
      thoughtBlockCache.set(key, val);
      return val;
    }

    function setCachedThoughtBlock(text, val, engine = getThoughtTranslateEngine(), scopeOverride = '') {
      if (!text || typeof val !== 'string') return;
      const scope = scopeOverride || getThoughtCacheScope(engine);
      const key = `${scope}:${text}`;
      if (thoughtBlockCache.has(key)) {
        thoughtBlockCache.delete(key);
      } else if (thoughtBlockCache.size >= THOUGHT_BLOCK_CACHE_MAX) {
        const oldest = thoughtBlockCache.keys().next().value;
        if (oldest !== undefined) thoughtBlockCache.delete(oldest);
      }
      thoughtBlockCache.set(key, val);
    }

    function encodeGrpcWebJsonFrame(bodyObj) {
      const encoded = new TextEncoder().encode(JSON.stringify(bodyObj || {}));
      const out = new Uint8Array(5 + encoded.byteLength);
      const view = new DataView(out.buffer);
      view.setUint8(0, 0);
      view.setUint32(1, encoded.byteLength, false);
      out.set(encoded, 5);
      return out;
    }

    function decodeGrpcWebJsonResponse(arrayBuffer) {
      const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer || 0);
      const decoder = new TextDecoder('utf-8');
      let offset = 0;
      let dataObj = null;
      let grpcStatus = 0;
      let grpcMessage = '';

      while (offset + 5 <= bytes.byteLength) {
        const flags = bytes[offset];
        const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 5);
        const len = view.getUint32(1, false);
        offset += 5;
        if (offset + len > bytes.byteLength) break;
        const frameText = decoder.decode(bytes.subarray(offset, offset + len));
        offset += len;
        if ((flags & 0x80) !== 0) {
          for (const line of frameText.split(/\r?\n/)) {
            const colon = line.indexOf(':');
            if (colon <= 0) continue;
            const k = line.slice(0, colon).trim().toLowerCase();
            const v = line.slice(colon + 1).trim();
            if (k === 'grpc-status') grpcStatus = Number(v) || 0;
            else if (k === 'grpc-message') {
              try {
                grpcMessage = decodeURIComponent(v);
              } catch (_e) {
                grpcMessage = v;
              }
            }
          }
        } else if (flags === 0) {
          if (frameText.trim()) dataObj = JSON.parse(frameText);
        }
      }
      if (grpcStatus !== 0) {
        throw Object.assign(new Error(grpcMessage || `gRPC 错误 (${grpcStatus})`), {
          status: grpcStatus === 3 ? 400 : grpcStatus === 5 ? 404 : 500,
          grpcStatus,
        });
      }
      return dataObj || {};
    }

    async function sendSameOriginLsFormat(url, method, payloadObj, asGrpcWeb, { signal = null } = {}) {
      let targetOrigin = '';
      try {
        targetOrigin = new URL(url).origin;
      } catch (_e) {
        throw new Error('无效的语言服务地址');
      }
      if (!isTrustedLoopbackOrigin(targetOrigin)) {
        throw new Error('拒绝向非本机回环服务发送会话凭证');
      }
      if (signal && signal.aborted) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      const headers = {
        'Content-Type': asGrpcWeb ? 'application/grpc-web+json' : 'application/json',
      };
      if (asGrpcWeb) {
        headers['X-Grpc-Web'] = '1';
        headers['X-User-Agent'] = 'CONNECT_ES_USER_AGENT';
      } else {
        headers['Connect-Protocol-Version'] = '1';
      }
      const csrf = resolveRendererCsrfToken(targetOrigin);
      if (csrf) {
        headers['x-codeium-csrf-token'] = csrf;
      }
      const body = asGrpcWeb ? encodeGrpcWebJsonFrame(payloadObj || {}) : JSON.stringify(payloadObj || {});
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const onExternalAbort = () => {
        try {
          controller?.abort();
        } catch (_e) {}
      };
      if (signal && controller) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = controller ? setTimeout(() => controller.abort(), 45000) : null;
      try {
        const res = await lsRpcEnv.origFetch(url, {
          method: 'POST',
          headers,
          body,
          ...(controller ? { signal: controller.signal } : {}),
        });
        const ct = String(
          res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : ''
        ).toLowerCase();
        if (!res.ok) {
          let errMsg = `RPC ${method} HTTP ${res.status}`;
          try {
            const txt = await res.text();
            const j = JSON.parse(txt);
            if (j?.message) errMsg = String(j.message);
          } catch (_e) {}
          if (res.status === 401 || res.status === 403) {
            errMsg = `会话鉴权失败 (HTTP ${res.status})，请先发一条消息或刷新重试`;
          }
          throw Object.assign(new Error(errMsg), { status: res.status });
        }
        if (asGrpcWeb || ct.includes('grpc-web')) {
          const buf = await res.arrayBuffer();
          return decodeGrpcWebJsonResponse(buf);
        }
        const txt = await res.text();
        return txt ? JSON.parse(txt) : {};
      } finally {
        if (timer) clearTimeout(timer);
        if (signal && controller) {
          signal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    async function callSameOriginLsRpc(method, payloadObj, { signal = null } = {}) {
      if (typeof lsRpcEnv.origFetch !== 'function') {
        throw new Error('同源 RPC 通道未就绪');
      }
      const candidateBase =
        (lsRpcEnv.origin && isTrustedLoopbackOrigin(lsRpcEnv.origin) ? lsRpcEnv.origin : '') ||
        getHostLoopbackOrigin();
      if (!candidateBase) {
        throw new Error('等待会话就绪，请先操作一下页面后点击重试');
      }
      const url = `${candidateBase}/exa.language_server_pb.LanguageServerService/${method}`;
      try {
        return await sendSameOriginLsFormat(url, method, payloadObj, false, { signal });
      } catch (err) {
        if (err && (err.aborted || err.name === 'AbortError')) throw err;
        if (err && (err.status === 415 || err.status === 400 || err.status === 404)) {
          return await sendSameOriginLsFormat(url, method, payloadObj, true, { signal });
        }
        throw err;
      }
    }

    function normalizeRendererModelCatalog(configs) {
      if (!Array.isArray(configs)) return [];
      const out = [];
      const seen = new Set();
      for (const cfg of configs) {
        if (!cfg || typeof cfg !== 'object') continue;
        const model = String(cfg.modelOrAlias?.model || '').trim();
        if (!model || seen.has(model)) continue;
        seen.add(model);
        const label = String(cfg.label || cfg.modelId || model).trim() || model;
        out.push({ model, label });
      }
      return out;
    }

    function rankRendererAccountModels(configs) {
      const list = normalizeRendererModelCatalog(configs).filter((item) => {
        const hay = `${item.model} ${item.label}`;
        return !/image|audio|tts|embed|video/i.test(item.model) && !/orchestrator/i.test(hay);
      });
      const score = (item) => {
        const hay = `${item.model} ${item.label}`;
        const isThinking = /thinking/i.test(hay);
        const isFlash = /flash/i.test(hay);
        const isLite = /haiku|mini|lite/i.test(hay);
        const isLow = /\blow\b|\bminimal\b/i.test(item.label) || !/\b(medium|high|xhigh)\b/i.test(item.label);
        const isMed = /\bmedium\b/i.test(item.label);
        if (!isThinking && isFlash) return isLow ? 8 : isMed ? 10 : 12;
        if (!isThinking && isLite) return isLow ? 14 : 16;
        if (/gpt-oss/i.test(hay)) return 18;
        if (!isThinking && /claude/i.test(hay)) return isLow ? 20 : 22;
        if (!isThinking) return isLow ? 26 : 30;
        if (isFlash) return 40;
        return 50;
      };
      return list
        .map((item, idx) => ({ item, sc: score(item), idx }))
        .sort((a, b) => a.sc - b.sc || a.idx - b.idx)
        .map((x) => x.item);
    }

    function pickPreferredRendererModel(configs, { strategy = 'fast', modelId = 'auto', currentModel = '' } = {}) {
      const list = normalizeRendererModelCatalog(configs);
      const cur = String(currentModel || '').trim();
      const wanted = String(modelId || '').trim();
      if (wanted && /^MODEL_[A-Z0-9_]{2,80}$/.test(wanted)) {
        const hitBuiltin = BUILTIN_FAST_TRANSLATE_MODELS.find((x) => x.model === wanted);
        const hitAcct = list.find((x) => x.model === wanted);
        return { model: wanted, label: hitBuiltin?.label || hitAcct?.label || wanted };
      }
      if (wanted === 'current' || (!wanted && strategy === 'current')) {
        if (cur) return list.find((x) => x.model === cur) || { model: cur, label: cur };
      }
      return { ...BUILTIN_FAST_TRANSLATE_MODELS[0] };
    }

    function buildRendererModelPrompt(joinedText, count) {
      const sepRule = count > 1 ? '；原样独立成行保留[[KDP_n]]分段标记' : '';
      return `将以下AI思考过程逐段意译为自然流畅的简体中文。哪怕是极短的英文标题或短语也必须译为中文，禁止漏译或照抄英文句子；仅输出译文，禁止解释或代码块外壳；原样保留__KDC0__等占位符、代码标识符、路径与专有名词${sepRule}：\n${joinedText}`;
    }

    function splitRendererBatchTranslation(joined, count) {
      const regex = /\s*\[\[\s*KDP_(\d+)\s*\]\]\s*/g;
      const parts = [];
      let lastEnd = 0;
      let expectedIdx = 1;
      let m;
      while ((m = regex.exec(joined)) !== null) {
        const idx = Number(m[1]);
        if (idx !== expectedIdx) return null;
        parts.push(joined.slice(lastEnd, m.index).trim());
        lastEnd = m.index + m[0].length;
        expectedIdx++;
      }
      parts.push(joined.slice(lastEnd).trim());
      if (parts.length !== count || expectedIdx !== count) return null;
      return parts;
    }

    function parseRendererModelResponse(raw, expectedCount) {
      let cleaned = String(raw ?? '').trim();
      const fenceMatch = cleaned.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
      if (fenceMatch) cleaned = fenceMatch[1].trim();
      if (!cleaned) return null;
      if (expectedCount <= 1) return [cleaned];
      return splitRendererBatchTranslation(cleaned, expectedCount);
    }

    async function getRendererModelCatalog() {
      const age = Date.now() - lsRpcEnv.catalogFetchedAt;
      if (
        lsRpcEnv.catalogFetchedAt > 0 &&
        age < 300000 &&
        Array.isArray(lsRpcEnv.modelCatalog) &&
        lsRpcEnv.modelCatalog.length > 0
      ) {
        return lsRpcEnv.modelCatalog;
      }
      if (lsRpcEnv.catalogPending) return lsRpcEnv.catalogPending;
      lsRpcEnv.catalogPending = callSameOriginLsRpc('GetUserStatus', {})
        .then((res) => {
          const configs =
            res?.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
            res?.cascadeModelConfigData?.clientModelConfigs ||
            [];
          if (Array.isArray(configs) && configs.length > 0) {
            lsRpcEnv.modelCatalog = configs;
            lsRpcEnv.catalogFetchedAt = Date.now();
          } else {
            lsRpcEnv.catalogFetchedAt = 0;
          }
          return lsRpcEnv.modelCatalog || [];
        })
        .catch(() => {
          lsRpcEnv.catalogFetchedAt = 0;
          return lsRpcEnv.modelCatalog || [];
        })
        .finally(() => {
          lsRpcEnv.catalogPending = null;
        });
      return lsRpcEnv.catalogPending;
    }

    function planRendererProgressiveBatches(clean) {
      if (!clean.length) return [];
      if (clean.length === 1) return [[clean[0]]];
      const batches = [[clean[0]], [clean[1]]];
      let cur = [];
      let curChars = 0;
      for (let i = 2; i < clean.length; i++) {
        const s = clean[i];
        const sepCost = cur.length > 0 ? 16 : 0;
        if (cur.length > 0 && (cur.length >= 2 || curChars + sepCost + s.length > 750)) {
          batches.push(cur);
          cur = [s];
          curChars = s.length;
        } else {
          cur.push(s);
          curChars += sepCost + s.length;
        }
      }
      if (cur.length > 0) batches.push(cur);
      return batches;
    }

    async function listRendererTranslationModels() {
      let configs = Array.isArray(lsRpcEnv.modelCatalog) ? lsRpcEnv.modelCatalog : [];
      if (!configs.length && resolveRendererCsrfToken() && typeof lsRpcEnv.origFetch === 'function') {
        try {
          configs = await getRendererModelCatalog();
        } catch (_e) {}
      }
      const out = [];
      const seen = new Set();
      for (const b of BUILTIN_FAST_TRANSLATE_MODELS) {
        seen.add(b.model);
        out.push({ id: b.model, label: b.label, group: 'fast' });
      }
      for (const a of rankRendererAccountModels(configs)) {
        if (seen.has(a.model)) continue;
        seen.add(a.model);
        out.push({ id: a.model, label: a.label, group: 'account' });
      }
      if (out.length === BUILTIN_FAST_TRANSLATE_MODELS.length) {
        try {
          const res = await bridgeCall('thought.listModels', {});
          if (Array.isArray(res?.models)) {
            for (const m of res.models) {
              if (m?.id && !seen.has(m.id)) {
                seen.add(m.id);
                out.push(m);
              }
            }
          }
        } catch (_e) {}
      }
      return out;
    }

    function splitLongThoughtText(text, maxLen = 3600) {
      const s = String(text || '').trim();
      if (s.length <= maxLen) return [s];
      const chunks = [];
      let pos = 0;
      while (pos < s.length) {
        if (s.length - pos <= maxLen) {
          chunks.push(s.slice(pos));
          break;
        }
        const slice = s.slice(pos, pos + maxLen);
        let cut = Math.max(
          slice.lastIndexOf('\n'),
          slice.lastIndexOf('。'),
          slice.lastIndexOf('. '),
          slice.lastIndexOf('! '),
          slice.lastIndexOf('? ')
        );
        if (cut < Math.floor(maxLen * 0.45)) {
          const sp = slice.lastIndexOf(' ');
          cut = sp >= Math.floor(maxLen * 0.5) ? sp : maxLen;
        } else if (slice[cut] === '.' || slice[cut] === '!' || slice[cut] === '?' || slice[cut] === '。') {
          cut += 1;
        }
        const piece = s.slice(pos, pos + cut).trim();
        if (piece) chunks.push(piece);
        pos += Math.max(1, cut);
        while (pos < s.length && /\s/.test(s[pos])) pos++;
      }
      return chunks.length ? chunks : [s];
    }

    async function translateTextsViaRendererModel(texts, { modelId = 'auto', onPartial, signal = null, isCancelled = null } = {}) {
      const checkAborted = () => Boolean((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled()));
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      let configs = Array.isArray(lsRpcEnv.modelCatalog) ? lsRpcEnv.modelCatalog : [];
      const needCatalog = modelId === 'current' || !/^MODEL_[A-Z0-9_]{2,80}$/.test(modelId);
      if (needCatalog && !configs.length) {
        configs = await getRendererModelCatalog();
      } else if (!configs.length) {
        void getRendererModelCatalog();
      }
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      const normalized = normalizeRendererModelCatalog(configs);
      const rankedAccount = rankRendererAccountModels(configs);
      const picked = pickPreferredRendererModel(configs, {
        strategy: modelId === 'current' ? 'current' : 'fast',
        modelId,
        currentModel: lsRpcEnv.lastModel,
      });

      const candidates = [];
      const seenCand = new Set();
      const pushCand = (model, label) => {
        const key = String(model || '').trim();
        if (seenCand.has(key)) return;
        seenCand.add(key);
        candidates.push({ model: key, label: label || key });
      };
      if (picked.model) pushCand(picked.model, picked.label);
      for (const b of BUILTIN_FAST_TRANSLATE_MODELS) pushCand(b.model, b.label);
      for (const a of rankedAccount.slice(0, 3)) pushCand(a.model, a.label);
      if (lsRpcEnv.lastModel) {
        const hit = normalized.find((x) => x.model === lsRpcEnv.lastModel);
        pushCand(lsRpcEnv.lastModel, hit?.label || lsRpcEnv.lastModel);
      }
      candidates.push({ model: '', label: '默认模型' });

      let activeCandIdx = 0;
      let activeModel = candidates[0].model;
      let activeLabel = candidates[0].label;

      const askModel = async (promptText) => {
        let lastErr = null;
        for (let i = activeCandIdx; i < candidates.length; i++) {
          if (checkAborted()) {
            throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
          }
          const cand = candidates[i];
          const reqBody = cand.model ? { prompt: promptText, model: cand.model } : { prompt: promptText };
          try {
            const res = await callSameOriginLsRpc('GetModelResponse', reqBody, { signal });
            const text = String(res?.response || '').trim();
            if (!text) throw new Error('模型返回空翻译结果');
            activeCandIdx = i;
            activeModel = cand.model;
            activeLabel = cand.label;
            return text;
          } catch (err) {
            if (err && (err.aborted || err.name === 'AbortError')) throw err;
            lastErr = err;
            const retryable =
              err &&
              (err.status === 400 ||
                err.status === 404 ||
                err.status === 500 ||
                /invalid|unknown|unsupported|not found|unrecognized|model/i.test(String(err.message || '')));
            if (!retryable || i === candidates.length - 1) throw err;
          }
        }
        throw lastErr || new Error('模型翻译失败');
      };

      // 对超长段落按句/行分块翻译并拼回完整段落，绝不静默丢弃尾部
      const rawItems = texts.slice(0, 200).map((t) => String(t ?? '').trim());
      const expandedChunks = [];
      const itemChunkPlan = [];
      const seenChunk = new Set();
      for (const fullText of rawItems) {
        if (!fullText) {
          itemChunkPlan.push({ fullText: '', chunks: [] });
          continue;
        }
        const parts = splitLongThoughtText(fullText, 3600);
        itemChunkPlan.push({ fullText, chunks: parts });
        for (const p of parts) {
          if (p && !seenChunk.has(p)) {
            seenChunk.add(p);
            expandedChunks.push(p);
          }
        }
      }

      const batches = planRendererProgressiveBatches(expandedChunks);
      const chunkMapOut = new Map();

      let bCursor = 0;
      let nextItemCommitIdx = 0;
      async function runBatchWorker() {
        while (bCursor < batches.length) {
          if (checkAborted()) return;
          const batchIdx = bCursor++;
          const batch = batches[batchIdx];
          let results;
          if (batch.length === 1) {
            const raw = await askModel(buildRendererModelPrompt(batch[0], 1));
            const parsed = parseRendererModelResponse(raw, 1);
            if (!parsed) throw new Error('模型返回空翻译结果');
            results = parsed;
          } else {
            const combined = batch.map((t, idx) => (idx === 0 ? t : `\n\n[[KDP_${idx}]]\n\n${t}`)).join('');
            const raw = await askModel(buildRendererModelPrompt(combined, batch.length));
            const split = parseRendererModelResponse(raw, batch.length);
            if (split) {
              results = split;
            } else {
              results = new Array(batch.length);
              let cursor = 0;
              await Promise.all(
                Array.from({ length: Math.min(2, batch.length) }, async () => {
                  while (cursor < batch.length) {
                    if (checkAborted()) return;
                    const idx = cursor++;
                    const singleRaw = await askModel(buildRendererModelPrompt(batch[idx], 1));
                    const parsed = parseRendererModelResponse(singleRaw, 1);
                    results[idx] = parsed ? parsed[0] : batch[idx];
                  }
                })
              );
            }
          }
          if (checkAborted()) return;
          for (let i = 0; i < batch.length; i++) {
            const src = batch[i];
            const dst = results[i] ?? src;
            chunkMapOut.set(src, dst);
          }
          // 严格按段落先后顺序连续提交（前面段落未齐前绝不跳贴后面段落）
          const orderedPairs = [];
          while (nextItemCommitIdx < itemChunkPlan.length) {
            const plan = itemChunkPlan[nextItemCommitIdx];
            if (!plan.fullText) {
              nextItemCommitIdx++;
              continue;
            }
            if (!plan.chunks.every((c) => chunkMapOut.has(c))) break;
            const joined = plan.chunks.map((c) => chunkMapOut.get(c) ?? c).join('\n');
            orderedPairs.push({ src: plan.fullText, dst: joined });
            nextItemCommitIdx++;
          }
          if (orderedPairs.length > 0 && typeof onPartial === 'function' && !checkAborted()) {
            onPartial(orderedPairs, { model: activeModel, modelLabel: activeLabel });
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(4, Math.max(1, batches.length)) }, () => runBatchWorker()));
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }

      return {
        translations: itemChunkPlan.map((plan) => {
          if (!plan.fullText) return '';
          return plan.chunks.map((c) => chunkMapOut.get(c) ?? c).join('\n');
        }),
        engine: 'model',
        model: activeModel,
        modelLabel: activeLabel,
      };
    }

    async function requestThoughtTranslation(texts, { onPartial, signal = null, isCancelled = null } = {}) {
      const engine = getThoughtTranslateEngine();
      const modelId = getThoughtTranslateModelId();
      const modelStrategy = modelId === 'current' ? 'current' : 'fast';
      if (engine === 'google') {
        const res = await bridgeCall('thought.translate', { texts });
        return { ...(res || {}), engine: 'google', modelLabel: '免费网页翻译' };
      }

      const targetOrigin =
        (lsRpcEnv.origin && isTrustedLoopbackOrigin(lsRpcEnv.origin) ? lsRpcEnv.origin : '') ||
        getHostLoopbackOrigin();
      // 多段内容且渲染进程 CSRF 令牌就绪时优先走同源并发流水，享受首段秒出与逐段翻面
      const canSameOriginStream =
        texts.length > 1 &&
        Boolean(targetOrigin) &&
        Boolean(resolveRendererCsrfToken(targetOrigin)) &&
        typeof lsRpcEnv.origFetch === 'function';
      if (canSameOriginStream) {
        try {
          return await translateTextsViaRendererModel(texts, { modelId, onPartial, signal, isCancelled });
        } catch (err) {
          if (err && (err.aborted || err.name === 'AbortError')) throw err;
          if (err && (err.status === 401 || err.status === 403)) {
            // 若页面令牌暂时失效，交由主进程再试一次
          } else {
            throw err;
          }
        }
      }

      if ((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled())) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }

      try {
        return await bridgeCall('thought.translateModel', {
          texts,
          modelStrategy,
          modelId,
          currentModel: lsRpcEnv.lastModel,
        });
      } catch (err) {
        if ((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled())) {
          throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
        }
        const canFallbackToRenderer =
          err &&
          (err.code === 'unknown_action' ||
            err.code === 'ls_unavailable' ||
            /未知操作|未就绪|unknown_action/i.test(String(err.message || '')));
        if (canFallbackToRenderer) {
          return await translateTextsViaRendererModel(texts, { modelId, onPartial, signal, isCancelled });
        }
        throw err;
      }
    }

    function isThoughtPrefsReady() {
      return stateLoadedOnce || typeof thoughtPrefOverrides.autoTranslateThinking === 'boolean';
    }

    function isThoughtAutoTranslateEnabled() {
      if (pluginDisabled) return false;
      if (stateData && stateData.cnToolkit && stateData.cnToolkit.state) {
        return stateData.cnToolkit.state.autoTranslateThinking !== false;
      }
      if (typeof thoughtPrefOverrides.autoTranslateThinking === 'boolean') {
        return thoughtPrefOverrides.autoTranslateThinking;
      }
      return false;
    }

    function ensureThoughtTranslateStyles() {
      try {
        if (document.getElementById(THOUGHT_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = THOUGHT_STYLE_ID;
        style.textContent = `
          .${THOUGHT_ORIG_HIDDEN_CLS} { display: none !important; }
          .kd-thought-ctrl {
            position: absolute;
            top: 2px;
            right: 4px;
            z-index: 2;
            display: inline-flex;
            align-items: center;
            gap: 2px;
            padding: 2px 4px;
            border-radius: 7px;
            border: 1px solid transparent;
            font-size: 11px;
            line-height: 1.2;
            color: var(--muted-foreground, #888);
            opacity: 0.72;
            transition:
              opacity 150ms cubic-bezier(0.2, 0, 0, 1),
              background-color 150ms cubic-bezier(0.2, 0, 0, 1),
              border-color 150ms cubic-bezier(0.2, 0, 0, 1);
            user-select: none;
            pointer-events: auto;
          }
          .kd-thought-ctrl.kd-has-trailing {
            right: 28px;
          }
          .kd-thought-ctrl:hover,
          .kd-thought-ctrl:focus-within {
            opacity: 1;
            background: color-mix(in srgb, var(--card, #222327) 84%, transparent);
            border-color: var(--border, rgba(128, 128, 128, 0.22));
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
          }
          .kd-thought-ctrl[data-theme="light"]:hover,
          .kd-thought-ctrl[data-theme="light"]:focus-within {
            background: color-mix(in srgb, var(--card, #ffffff) 88%, transparent);
            border-color: rgba(15, 23, 42, 0.12);
          }
          .kd-thought-ctrl-state {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 11px;
            color: var(--muted-foreground, #888);
            padding: 1px 4px;
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
          }
          .kd-thought-ctrl-state.err { color: #e56b6f; }
          .kd-thought-ctrl-state.loading::before {
            content: "";
            width: 5px;
            height: 5px;
            border-radius: 50%;
            background: var(--primary, #38bdf8);
            animation: kdThPulse 1.6s ease-in-out infinite;
          }
          @keyframes kdThPulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.35; transform: scale(0.8); }
          }
          .kd-thought-tab {
            border: 1px solid transparent;
            background: transparent;
            color: var(--muted-foreground, #888);
            font: inherit;
            font-size: 11px;
            line-height: 1.2;
            padding: 2px 5px;
            border-radius: 5px;
            cursor: pointer;
            transition:
              background-color 140ms cubic-bezier(0.2, 0, 0, 1),
              color 140ms cubic-bezier(0.2, 0, 0, 1),
              border-color 140ms cubic-bezier(0.2, 0, 0, 1),
              transform 90ms cubic-bezier(0.2, 0, 0, 1);
          }
          .kd-thought-tab:hover {
            background: var(--muted, rgba(128, 128, 128, 0.14));
            color: var(--secondary-foreground, inherit);
          }
          .kd-thought-tab:active { transform: scale(0.95); }
          .kd-thought-tab.on {
            background: var(--muted, rgba(128, 128, 128, 0.18));
            border-color: var(--border, rgba(128, 128, 128, 0.25));
            color: var(--secondary-foreground, inherit);
            font-weight: 500;
          }
          .kd-thought-tab.err { color: #e56b6f; }
          .kd-thought-model-btn { max-width: 116px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.92; font-weight: 500; }
          .kd-th-pending {
            opacity: 0.56;
            animation: kdThPending 1.8s ease-in-out infinite;
          }
          @keyframes kdThPending {
            0%, 100% { opacity: 0.48; }
            50% { opacity: 0.72; }
          }
          .kd-th-reveal {
            animation: kdThReveal 190ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          @keyframes kdThReveal {
            from { opacity: 0.54; transform: translate3d(0, 2px, 0); }
            to { opacity: 1; transform: translate3d(0, 0, 0); }
          }
          .kd-thought-menu {
            position: fixed;
            z-index: 2147483001;
            min-width: 224px;
            max-width: 280px;
            max-height: min(360px, calc(100vh - 32px));
            overflow-y: auto;
            padding: 6px;
            border-radius: 10px;
            border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
            background: color-mix(in srgb, var(--card, #1e2024) 92%, transparent);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            color: var(--foreground, #f4f4f5);
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.06);
            font-size: 12px;
            line-height: 1.35;
            user-select: none;
            scrollbar-width: thin;
            transform-origin: top right;
            opacity: 0;
            transform: translate3d(0, -4px, 0) scale(0.97);
            transition: opacity 160ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          .kd-thought-menu.open {
            opacity: 1;
            transform: translate3d(0, 0, 0) scale(1);
          }
          .kd-thought-menu.closing {
            pointer-events: none;
            opacity: 0;
            transform: scale(0.985);
            transition: opacity 120ms cubic-bezier(0.4, 0, 1, 1), transform 120ms cubic-bezier(0.4, 0, 1, 1);
          }
          .kd-thought-menu[data-theme="light"] {
            background: color-mix(in srgb, #ffffff 94%, transparent);
            color: #1d1f21;
            border-color: rgba(15, 23, 42, 0.11);
            box-shadow: 0 10px 28px rgba(0, 0, 0, 0.11), 0 1px 4px rgba(0, 0, 0, 0.06);
          }
          .kd-thought-menu-hd {
            padding: 5px 8px 3px;
            font-size: 10.5px;
            font-weight: 600;
            color: var(--muted-foreground, #888);
          }
          .kd-thought-menu-item {
            width: 100%;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 6px 8px;
            border: 1px solid transparent;
            border-radius: 6px;
            background: transparent;
            color: inherit;
            font: inherit;
            text-align: left;
            cursor: pointer;
            transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), border-color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
          }
          .kd-thought-menu-item:hover { background: var(--muted, rgba(128, 128, 128, 0.14)); }
          .kd-thought-menu-item:active { transform: scale(0.98); }
          .kd-thought-menu-item.on {
            background: color-mix(in srgb, var(--primary, #3b82f6) 16%, transparent);
            border-color: color-mix(in srgb, var(--primary, #3b82f6) 34%, transparent);
            color: var(--primary, #60a5fa);
            font-weight: 500;
          }
          .kd-thought-menu[data-theme="light"] .kd-thought-menu-item.on {
            color: var(--primary, #007acc);
          }
          .kd-thought-menu-sep {
            height: 1px;
            margin: 5px 4px;
            background: var(--border, rgba(128, 128, 128, 0.18));
          }
          .kd-thought-trans-wrap {
            margin: 0;
            padding: 0 4px 0 8px;
            box-sizing: border-box;
            color: inherit;
            font-size: inherit;
            line-height: 1.55;
            word-break: break-word;
          }
          .kd-thought-trans-wrap.kd-bilingual {
            margin-top: 8px;
            padding-top: 8px;
            border-top: 1px dashed var(--border, rgba(128, 128, 128, 0.25));
          }
          .kd-thought-body.hidden { display: none; }
          .kd-th-p { margin: 0 0 8px 0; }
          .kd-th-p:last-child { margin-bottom: 0; }
          .kd-th-h { margin: 8px 0 4px 0; font-weight: 600; font-size: 13px; }
          .kd-th-h:first-child { margin-top: 0; }
          .kd-th-li { margin: 0 0 4px 0; padding-left: 14px; position: relative; }
          .kd-th-li::before { content: "•"; position: absolute; left: 3px; opacity: 0.7; }
          .kd-th-quote {
            margin: 4px 0 6px 0;
            padding-left: 8px;
            border-left: 2px solid var(--border, rgba(128, 128, 128, 0.35));
            opacity: 0.92;
          }
          .kd-th-code {
            font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
            font-size: 12px;
            padding: 1px 4px;
            border-radius: 4px;
            background: var(--muted, rgba(128, 128, 128, 0.16));
          }
          .kd-th-pre {
            margin: 6px 0;
            padding: 6px 8px;
            border-radius: 6px;
            background: var(--muted, rgba(128, 128, 128, 0.14));
            font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
            font-size: 12px;
            white-space: pre-wrap;
            overflow-x: auto;
          }
          @media (prefers-reduced-motion: reduce) {
            .kd-thought-ctrl, .kd-thought-tab, .kd-thought-menu, .kd-thought-menu-item {
              transition-duration: 0.01ms !important;
            }
            .kd-thought-ctrl-state.loading::before, .kd-th-pending, .kd-th-reveal {
              animation: none !important;
            }
          }
        `;
        const host = document.head || document.documentElement;
        if (host && typeof host.appendChild === 'function') host.appendChild(style);
      } catch (_e) {}
    }

    function getThoughtTriggerLabel(btn) {
      if (!btn) return '';
      const aria = String(btn.getAttribute?.('aria-label') || '').trim();
      if (aria) return aria;
      const collect = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1) return '';
        if (node.hasAttribute?.('data-slot-out') || node.getAttribute?.('aria-hidden') === 'true') return '';
        if (isNonContentOwnEl(node)) return '';
        let out = '';
        for (const ch of Array.from(node.childNodes || [])) out += collect(ch);
        return out;
      };
      return collect(btn).replace(/\s+/g, ' ').trim() || String(btn.textContent || '').trim();
    }

    function isUntranslatedThoughtEcho(src, dst) {
      const a = String(src || '').replace(/\s+/g, ' ').trim();
      const b = String(dst || '').replace(/\s+/g, ' ').trim();
      if (!a || !b) return true;
      if (!blockNeedsTranslation(a)) return false;
      const zhInDst = (b.match(/[\u4e00-\u9fff]/g) || []).length;
      if (zhInDst > 0) return false;
      if (a.toLowerCase() === b.toLowerCase()) {
        const enWords = a.replace(/__KDC\d+__/g, ' ').match(/[A-Za-z]{2,}/g) || [];
        return enWords.length >= 4;
      }
      return false;
    }

    function isThoughtTriggerButton(btn) {
      if (!btn || isOwnNode(btn)) return false;
      const testId = btn.getAttribute ? btn.getAttribute('data-testid') : '';
      if (testId === 'thinking-collapsible-trigger') return true;
      const ariaLabel = String(btn.getAttribute?.('aria-label') || '').trim();
      if (ariaLabel && THOUGHT_LABEL_RE.test(ariaLabel)) return true;
      const text = getThoughtTriggerLabel(btn);
      return Boolean(text && THOUGHT_LABEL_RE.test(text));
    }

    function isNonContentOwnEl(el) {
      if (!el) return false;
      if (isOwnNode(el)) return true;
      if (el.getAttribute) {
        if (
          el.getAttribute(THOUGHT_ATTR) === '1' ||
          el.getAttribute(THOUGHT_CTRL_ATTR) === '1' ||
          el.getAttribute(THOUGHT_MENU_ATTR) === '1'
        ) {
          return true;
        }
      }
      return false;
    }

    function isSkippableThoughtSourceNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (isNonContentOwnEl(node)) return true;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'BUTTON' || tag === 'SVG' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return true;
      }
      if (node.getAttribute?.('aria-hidden') === 'true') return true;
      if (
        node.classList?.contains?.('kd-thought-ctrl') ||
        node.classList?.contains?.('kd-thought-trans-wrap') ||
        node.classList?.contains?.('kd-thought-menu')
      ) {
        return true;
      }
      return false;
    }

    function containsNestedThoughtTrigger(el, selfBtn) {
      if (!el || typeof el.querySelectorAll !== 'function') return false;
      const triggers = el.querySelectorAll('[data-testid="thinking-collapsible-trigger"]');
      for (const b of triggers) {
        if (b && b !== selfBtn) return true;
      }
      const buttons = el.querySelectorAll('button');
      for (const b of buttons) {
        if (!b || b === selfBtn || isNonContentOwnEl(b)) continue;
        if (b.hasAttribute?.('aria-expanded') && isThoughtTriggerButton(b)) return true;
      }
      return false;
    }

    function findScrollDivForButton(container, btn) {
      if (!container || !container.children) return null;
      const children = Array.from(container.children);
      const anchorIdx = children.findIndex((c) => c === btn || (typeof c?.contains === 'function' && c.contains(btn)));
      const candidates = anchorIdx >= 0 ? children.slice(anchorIdx + 1) : children;
      let fallback = null;
      for (const el of candidates) {
        if (!el || el === btn || (typeof el.contains === 'function' && el.contains(btn))) continue;
        if (isNonContentOwnEl(el)) continue;
        if (containsNestedThoughtTrigger(el, btn)) continue;
        const cls = String(el.className || '');
        if (cls.includes('overflow-y-auto')) return el;
        if (
          !fallback &&
          (el.tagName === 'DIV' || el.tagName === 'SECTION') &&
          ((el.children && el.children.length > 0) || Boolean(String(el.textContent || '').trim()))
        ) {
          fallback = el;
        }
      }
      return fallback;
    }

    function getThoughtOrigNodes(scrollDiv) {
      if (!scrollDiv || !scrollDiv.children) return [];
      return Array.from(scrollDiv.children).filter((c) => c && !isNonContentOwnEl(c));
    }

    function resolveThoughtContainerAndScroll(btn) {
      let cur = btn?.parentElement || null;
      for (let depth = 0; cur && depth < 4; depth++) {
        if (
          cur === document.body ||
          cur === document.documentElement ||
          isNonContentOwnEl(cur) ||
          cur.getAttribute?.('data-testid') === 'conversation-view'
        ) {
          break;
        }
        const scrollDiv = findScrollDivForButton(cur, btn);
        if (scrollDiv) {
          return { container: cur, scrollDiv };
        }
        cur = cur.parentElement;
      }
      return null;
    }

    function findExpandedThoughtPanels() {
      const buttons = Array.from(document.querySelectorAll('button[aria-expanded="true"]'));
      const seen = new Set();
      const panels = [];
      for (const btn of buttons) {
        if (!isThoughtTriggerButton(btn)) continue;
        const hit = resolveThoughtContainerAndScroll(btn);
        if (!hit) continue;
        const { container, scrollDiv } = hit;
        if (seen.has(scrollDiv)) continue;
        if (scrollDiv.hidden || scrollDiv.style?.display === 'none') continue;
        const origNodes = getThoughtOrigNodes(scrollDiv);
        if (!origNodes.length) continue;
        const innerBox = origNodes.length === 1 ? origNodes[0] : origNodes;
        seen.add(scrollDiv);
        const btnText = getThoughtTriggerLabel(btn);
        panels.push({
          container,
          btn,
          scrollDiv,
          innerBox,
          isStreaming: THOUGHT_STREAMING_RE.test(btnText),
        });
      }
      return panels;
    }

    const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE']);
    const NESTED_BLOCK_RE = /^(P|H[1-6]|LI|PRE|UL|OL|BLOCKQUOTE|DIV)$/;

    function hasChildBlockElement(el) {
      if (!el || !el.children) return false;
      for (const ch of el.children) {
        if (isSkippableThoughtSourceNode(ch)) continue;
        if (NESTED_BLOCK_RE.test(String(ch.tagName || '').toUpperCase())) return true;
        if (hasChildBlockElement(ch)) return true;
      }
      return false;
    }

    function normalizePreservingLineBreaks(str) {
      return String(str ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    function remapCodeTokensForSegment(segText, allCodes) {
      const localCodes = [];
      const indexMap = new Map();
      const mappedText = String(segText || '').replace(/__KDC(\d+)__/g, (m, nStr) => {
        const origIdx = Number(nStr);
        if (!Array.isArray(allCodes) || origIdx < 0 || origIdx >= allCodes.length) return m;
        let localIdx = indexMap.get(origIdx);
        if (localIdx === undefined) {
          localIdx = localCodes.length;
          localCodes.push(allCodes[origIdx]);
          indexMap.set(origIdx, localIdx);
        }
        return `__KDC${localIdx}__`;
      });
      return { text: mappedText, codes: localCodes };
    }

    function extractInlineWithCodeTokens(root) {
      const codes = [];
      function walkInline(node) {
        if (!node || isSkippableThoughtSourceNode(node)) return '';
        if (node.nodeType === 3) {
          return String(node.nodeValue ?? '');
        }
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') return '\n';
        if (tag === 'CODE') {
          const idx = codes.length;
          codes.push(String(node.textContent ?? ''));
          return `__KDC${idx}__`;
        }
        let out = '';
        for (const ch of Array.from(node.childNodes || [])) {
          out += walkInline(ch);
        }
        return out;
      }
      const raw = normalizePreservingLineBreaks(walkInline(root));
      return { text: raw, codes };
    }

    function extractThoughtBlocks(origRootOrNodes) {
      const roots = Array.isArray(origRootOrNodes) ? origRootOrNodes : origRootOrNodes ? [origRootOrNodes] : [];
      const blocks = [];

      function pushTextBlock(type, text, codes = []) {
        const clean = String(text || '').trim();
        if (!clean) return;
        blocks.push({ type, text: clean, codes });
      }

      function pushSplitInlineBlocks(type, text, codes = []) {
        const segs = String(text || '').split(/\n{2,}/);
        for (const seg of segs) {
          const trimmed = seg.trim();
          if (!trimmed) continue;
          if (!codes.length) {
            pushTextBlock(type, trimmed, []);
          } else {
            const remapped = remapCodeTokensForSegment(trimmed, codes);
            pushTextBlock(type, remapped.text, remapped.codes);
          }
        }
      }

      function walk(node) {
        if (!node || isSkippableThoughtSourceNode(node)) return;
        if (node.nodeType === 3) {
          const normText = normalizePreservingLineBreaks(node.nodeValue);
          if (normText) pushSplitInlineBlocks('p', normText, []);
          return;
        }
        const tag = String(node.tagName || '').toUpperCase();
        if (!tag || tag === 'STYLE' || tag === 'SCRIPT') return;
        if (tag === 'PRE') {
          const raw = String(node.textContent || '');
          if (raw.trim()) blocks.push({ type: 'pre', raw });
          return;
        }
        if ((BLOCK_TAGS.has(tag) || tag === 'DIV') && !hasChildBlockElement(node)) {
          const { text, codes } = extractInlineWithCodeTokens(node);
          const normType = tag.startsWith('H') ? 'h' : tag === 'LI' ? 'li' : tag === 'BLOCKQUOTE' ? 'quote' : 'p';
          pushSplitInlineBlocks(normType, text, codes);
          return;
        }
        for (const ch of Array.from(node.childNodes || [])) {
          walk(ch);
        }
      }

      for (const root of roots) {
        walk(root);
      }

      if (blocks.length === 0) {
        for (const root of roots) {
          const { text, codes } = extractInlineWithCodeTokens(root);
          if (text) pushSplitInlineBlocks('p', text, codes);
        }
      }
      return blocks;
    }

    function blockNeedsTranslation(text) {
      const clean = String(text || '')
        .replace(/__KDC\d+__/g, ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/(?:[A-Za-z]:)?(?:\/|\\)[^\s]+/g, ' ');
      const zhChars = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
      const enWords = clean.match(/[A-Za-z]{2,}/g) || [];
      const enLetters = enWords.reduce((sum, w) => sum + w.length, 0);
      if (zhChars === 0 && enWords.length >= 1 && enLetters >= 5) return true;
      if (enWords.length >= 2 && enLetters >= 10 && enLetters / Math.max(1, enLetters + zhChars * 2.5) >= 0.35) {
        return true;
      }
      if (enLetters >= 20 && /[A-Za-z]{2,}(?:\s+[A-Za-z0-9'’,-]+){3,}/.test(clean)) {
        return true;
      }
      return false;
    }

    function shouldTranslateBlocks(blocks) {
      return blocks.some((b) => b.type !== 'pre' && blockNeedsTranslation(b.text));
    }

    function formatTranslatedInlineHtml(text, codes) {
      const escaped = esc(text).replace(/\n/g, '<br>');
      return escaped.replace(/__KDC(\d+)__/g, (_m, nStr) => {
        const idx = Number(nStr);
        if (!Array.isArray(codes) || idx < 0 || idx >= codes.length) return _m;
        return `<code class="kd-th-code">${esc(codes[idx])}</code>`;
      });
    }

    function getPanelState(scrollDiv) {
      if (thoughtPanelStates && thoughtPanelStates.has(scrollDiv)) {
        return thoughtPanelStates.get(scrollDiv);
      }
      const st = {
        viewMode: 'translated',
        status: 'idle', // idle | ready | error（一旦有译文后绝不回退为 loading）
        updating: false,
        dirtyWhileUpdating: false,
        awaitingManual: false,
        errorMsg: '',
        modelLabel: '',
        signature: '',
        reqSeq: 0,
        followUpTries: 0,
        streamTimer: null,
        tailTimer: null,
        lastTailText: '',
        lastTailChangedAt: 0,
        partialDeferred: false,
        lastBlocks: [],
        lastBtn: null,
        container: null,
        ctrlEl: null,
        lastCtrlKey: '',
        lockedMinHeight: 0,
        origStyle: null,
      };
      if (thoughtPanelStates) thoughtPanelStates.set(scrollDiv, st);
      return st;
    }

    function sampleOrigMetrics(scrollDiv, innerBox, st) {
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];
      if (!scrollDiv || !origNodes.length || !st) return;
      if (origNodes.some((n) => n.classList && n.classList.contains(THOUGHT_ORIG_HIDDEN_CLS))) return;
      if (!st.lockedMinHeight) {
        const rectH = typeof scrollDiv.getBoundingClientRect === 'function' ? scrollDiv.getBoundingClientRect().height : 0;
        const h = Number(scrollDiv.clientHeight || rectH || 0);
        if (h > 0) st.lockedMinHeight = Math.min(Math.round(h), 600);
      }
      if (!st.origStyle && typeof getComputedStyle === 'function') {
        try {
          const firstNode = origNodes[0];
          const targetEl = firstNode?.firstElementChild || firstNode;
          const cs = getComputedStyle(targetEl);
          if (cs) {
            const next = {};
            if (cs.paddingLeft && cs.paddingLeft !== '0px') next.paddingLeft = cs.paddingLeft;
            if (cs.fontSize) next.fontSize = cs.fontSize;
            if (cs.lineHeight) next.lineHeight = cs.lineHeight;
            if (Object.keys(next).length > 0) st.origStyle = next;
          }
        } catch (_e) {}
      }
    }

    function closeThoughtModelMenu() {
      if (activeThoughtMenuEl) {
        const menuToClose = activeThoughtMenuEl;
        activeThoughtMenuEl = null;
        activeThoughtMenuAnchor = null;
        menuToClose.setAttribute(THOUGHT_MENU_ATTR, 'closing');
        if (prefersReducedMotion()) {
          try { menuToClose.remove(); } catch (_e) {}
        } else {
          menuToClose.classList.remove('open');
          menuToClose.classList.add('closing');
          setTimeout(() => {
            try { menuToClose.remove(); } catch (_e) {}
          }, 130);
        }
      }
    }

    function shortModelDisplayName(label, modelId) {
      const id = String(modelId || '').trim();
      if (id === 'current') return '跟随对话';
      const src = String(label || '').trim();
      if (/2\.5.*flash.*lite/i.test(src + id)) return '2.5 Lite';
      if (/2\.5.*flash/i.test(src + id) || id === 'auto' || !id) return '2.5 Flash';
      if (/gpt-oss/i.test(src + id)) return 'GPT-OSS';
      if (src) {
        return src
          .replace(/\((极速|超极速|Low|Medium|High|XHigh)\)/gi, '')
          .replace(/^Gemini\s+/i, '')
          .replace(/^Claude\s+/i, '')
          .trim()
          .slice(0, 12);
      }
      return '自选模型';
    }

    function resolveCurrentModelButtonMeta(st) {
      const mid = getThoughtTranslateModelId();
      if (mid === 'current') return { short: '跟随对话', full: '跟随当前对话模型' };
      const builtin = BUILTIN_FAST_TRANSLATE_MODELS.find((b) => b.model === mid);
      if (builtin) return { short: shortModelDisplayName(builtin.label, builtin.model), full: builtin.label };
      const catalog = normalizeRendererModelCatalog(lsRpcEnv.modelCatalog || []);
      const hit = catalog.find((c) => c.model === mid);
      if (hit) return { short: shortModelDisplayName(hit.label, hit.model), full: hit.label };
      if (/^MODEL_/.test(mid)) return { short: shortModelDisplayName('', mid), full: mid };
      if (st?.modelLabel) return { short: shortModelDisplayName(st.modelLabel, ''), full: st.modelLabel };
      return { short: '2.5 Flash', full: '自动极速 (Gemini 2.5 Flash)' };
    }

    function renderThoughtModelMenuItems(menuEl, modelsList, container, scrollDiv, inner, curSt) {
      const curModelId = getThoughtTranslateModelId();
      const curEngine = getThoughtTranslateEngine();

      const fastItems = [
        { id: 'auto', label: '自动优先极速 (2.5 Flash)' },
        { id: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite' },
      ];
      const acctItems = modelsList
        .filter(
          (m) =>
            m &&
            m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH' &&
            m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE'
        )
        .map((m) => ({ id: m.id, label: m.label || m.id }));
      const groups = [
        { title: '推荐极速', items: fastItems },
        ...(acctItems.length ? [{ title: '账号可用模型', items: acctItems }] : []),
        { title: '对话跟随', items: [{ id: 'current', label: '跟随当前对话模型' }] },
      ];

      const groupHtml = groups
        .map((gr) => {
          const rows = gr.items
            .map((it) => {
              const on = curEngine === 'model' && curModelId === it.id;
              return `<button type="button" class="kd-thought-menu-item${on ? ' on' : ''}" data-kd-menu-model="${esc(it.id)}"><span>${esc(it.label)}</span><span>${on ? '✓' : ''}</span></button>`;
            })
            .join('');
          return `<div class="kd-thought-menu-hd">${esc(gr.title)}</div>${rows}`;
        })
        .join('');

      const isGoogle = curEngine === 'google';
      const toggleEngineBtn = `<button type="button" class="kd-thought-menu-item${isGoogle ? ' on' : ''}" data-kd-menu-engine="${isGoogle ? 'model' : 'google'}"><span>${isGoogle ? '改用 AI 模型翻译（更自然）' : '免费在线翻译（不消耗额度）'}</span><span>${isGoogle ? '✓' : ''}</span></button>`;

      menuEl.innerHTML = `${groupHtml}<div class="kd-thought-menu-sep"></div>${toggleEngineBtn}`;

      menuEl.onclick = (e) => {
        const itemBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('button') : null;
        if (!itemBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const pickedModel = itemBtn.getAttribute('data-kd-menu-model');
        const pickedEngine = itemBtn.getAttribute('data-kd-menu-engine');
        closeThoughtModelMenu();
        if (pickedModel) {
          curSt.awaitingManual = false;
          curSt.signature = '';
          curSt.modelLabel = '';
          curSt.status = 'idle';
          saveThoughtPref({ thoughtTranslateEngine: 'model', thoughtTranslateModelId: pickedModel });
          void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
        } else if (pickedEngine) {
          curSt.signature = '';
          curSt.status = 'idle';
          saveThoughtPref({ thoughtTranslateEngine: pickedEngine });
          void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
        }
      };
    }

    function positionThoughtMenu(menuEl, anchorBtn) {
      const rect = typeof anchorBtn?.getBoundingClientRect === 'function' ? anchorBtn.getBoundingClientRect() : null;
      if (!rect || typeof window === 'undefined') return;
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const mh = Math.min(360, menuEl.offsetHeight || 220);
      const mw = Math.min(280, menuEl.offsetWidth || 236);
      const openAbove = rect.bottom + mh + 12 > vh && rect.top - mh - 8 > 8;
      const top = openAbove ? Math.max(8, Math.round(rect.top - mh - 6)) : Math.min(Math.max(8, vh - mh - 8), Math.round(rect.bottom + 5));
      const left = Math.max(8, Math.min(vw - mw - 8, Math.round(rect.right - mw)));
      menuEl.style.top = `${top}px`;
      menuEl.style.left = `${left}px`;
      menuEl.style.transformOrigin = openAbove ? 'bottom right' : 'top right';
    }

    function openThoughtModelMenu(anchorBtn, container, scrollDiv, inner, curSt) {
      if (activeThoughtMenuEl && activeThoughtMenuAnchor === anchorBtn) {
        closeThoughtModelMenu();
        return;
      }
      closeThoughtModelMenu();
      const menuEl = document.createElement('div');
      menuEl.setAttribute(THOUGHT_MENU_ATTR, '1');
      menuEl.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
      menuEl.className = 'kd-thought-menu';
      menuEl.dataset.theme = currentTheme;

      const initialModels = [
        ...BUILTIN_FAST_TRANSLATE_MODELS.map((b) => ({ id: b.model, label: b.label, group: 'fast' })),
        ...rankRendererAccountModels(lsRpcEnv.modelCatalog || [])
          .filter((a) => !BUILTIN_FAST_TRANSLATE_MODELS.some((b) => b.model === a.model))
          .map((a) => ({ id: a.model, label: a.label, group: 'account' })),
      ];
      renderThoughtModelMenuItems(menuEl, initialModels, container, scrollDiv, inner, curSt);
      (document.body || document.documentElement).appendChild(menuEl);
      positionThoughtMenu(menuEl, anchorBtn);
      activeThoughtMenuEl = menuEl;
      activeThoughtMenuAnchor = anchorBtn;

      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        menuEl.classList.add('open');
      } else {
        requestAnimationFrame(() => {
          if (activeThoughtMenuEl === menuEl) menuEl.classList.add('open');
        });
      }

      void listRendererTranslationModels()
        .then((fullModels) => {
          if (activeThoughtMenuEl === menuEl && menuEl.isConnected && Array.isArray(fullModels) && fullModels.length) {
            renderThoughtModelMenuItems(menuEl, fullModels, container, scrollDiv, inner, curSt);
            positionThoughtMenu(menuEl, anchorBtn);
          }
        })
        .catch(() => {});
    }

    function getOrCreateCtrlEl(container, scrollDiv, st) {
      let ctrlEl = st.ctrlEl;
      if (!ctrlEl || ctrlEl.parentElement !== container) {
        ctrlEl =
          Array.from(container.children || []).find((c) => c && c.getAttribute?.(THOUGHT_CTRL_ATTR) === '1') || null;
      }
      if (!ctrlEl) {
        if (typeof getComputedStyle === 'function') {
          try {
            if (getComputedStyle(container)?.position === 'static' && container.style) {
              container.style.position = 'relative';
            }
          } catch (_e) {}
        }
        ctrlEl = document.createElement('div');
        ctrlEl.setAttribute(THOUGHT_CTRL_ATTR, '1');
        ctrlEl.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        ctrlEl.className = 'kd-thought-ctrl';
        ctrlEl.addEventListener('click', (e) => {
          const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-kd-th-act]') : null;
          if (!btn) return;
          e.preventDefault();
          e.stopPropagation();
          const thAct = btn.getAttribute('data-kd-th-act');
          const curSt = getPanelState(scrollDiv);
          const origNodes = getThoughtOrigNodes(scrollDiv);
          if (!origNodes.length) return;
          const inner = origNodes.length === 1 ? origNodes[0] : origNodes;
          if (thAct === 'mode') {
            const nextMode = btn.getAttribute('data-kd-th-mode');
            if (nextMode === 'translated' || nextMode === 'bilingual' || nextMode === 'original') {
              curSt.viewMode = nextMode;
              renderThoughtOverlay(container, scrollDiv, inner, curSt);
            }
          } else if (thAct === 'retry') {
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
          } else if (thAct === 'translate-now') {
            curSt.awaitingManual = false;
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { manualTrigger: true });
          } else if (thAct === 'model-menu') {
            openThoughtModelMenu(btn, container, scrollDiv, inner, curSt);
          }
        });
        container.appendChild(ctrlEl);
      }
      st.ctrlEl = ctrlEl;
      return ctrlEl;
    }

    function removeThoughtCtrl(st) {
      if (st && st.ctrlEl) {
        if (activeThoughtMenuAnchor && st.ctrlEl.contains && st.ctrlEl.contains(activeThoughtMenuAnchor)) {
          closeThoughtModelMenu();
        }
        try {
          st.ctrlEl.remove();
        } catch (_e) {}
        st.ctrlEl = null;
        st.lastCtrlKey = '';
      }
    }

    function formatShortThoughtErr(msg) {
      const raw = String(msg || '').trim();
      if (!raw) return '翻译失败';
      if (/超时|timeout|abort/i.test(raw)) return '翻译超时';
      const m = raw.match(/HTTP\s*(\d{3})/i);
      if (m) return `翻译失败(${m[1]})`;
      if (/未就绪|会话/i.test(raw)) return '等待连接';
      return '翻译失败';
    }

    function renderThoughtCtrl(container, scrollDiv, innerBox, st) {
      if (!container || !st) return;
      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      const hasAnyTranslated = blocks.some(
        (b) =>
          b.type !== 'pre' &&
          blockNeedsTranslation(b.text) &&
          getCachedThoughtBlock(b.text, engine, scope) !== null
      );
      if (!hasAnyTranslated && !st.updating && st.status !== 'error' && !st.awaitingManual) {
        removeThoughtCtrl(st);
        return;
      }

      const ctrlEl = getOrCreateCtrlEl(container, scrollDiv, st);
      ctrlEl.style.display = '';
      ctrlEl.dataset.theme = currentTheme;
      const firstEl = container.firstElementChild;
      const hasTrailing = Boolean(
        firstEl &&
          firstEl !== st.lastBtn &&
          typeof firstEl.contains === 'function' &&
          firstEl.contains(st.lastBtn) &&
          firstEl.children &&
          firstEl.children.length > 1
      );
      if (ctrlEl.classList) {
        ctrlEl.classList.toggle('kd-has-trailing', hasTrailing);
      }

      // 修复单向门 Bug：无论当前是 AI 模型还是免费在线翻译，始终保留切换菜单入口，点击即可双向切换！
      const modelMeta = engine === 'model' ? resolveCurrentModelButtonMeta(st) : { short: '免费翻译', full: '免费在线翻译' };
      const modelBtnHtml = `<button type="button" class="kd-thought-tab kd-thought-model-btn" data-kd-th-act="model-menu" title="切换思考翻译方式与模型（当前：${esc(modelMeta.full)}）">${esc(modelMeta.short)} ▾</button>`;

      const ctrlKey = `${scope}|${getThoughtTranslateTrigger()}|${hasAnyTranslated ? 1 : 0}|${st.updating ? 1 : 0}|${st.awaitingManual ? 1 : 0}|${st.status}|${st.errorMsg || ''}|${st.viewMode}|${modelMeta.short}|${hasTrailing ? 1 : 0}`;
      if (st.lastCtrlKey === ctrlKey) return;
      st.lastCtrlKey = ctrlKey;

      let html = '';
      if (!hasAnyTranslated) {
        if (st.updating) {
          html = `${modelBtnHtml}<span class="kd-thought-ctrl-state loading">翻译中…</span>`;
        } else if (st.status === 'error') {
          html =
            `${modelBtnHtml}<span class="kd-thought-ctrl-state err" title="${esc(st.errorMsg || '翻译失败')}">${esc(formatShortThoughtErr(st.errorMsg))}</span>` +
            `<button type="button" class="kd-thought-tab" data-kd-th-act="retry" title="${esc(st.errorMsg || '重试')}">重试</button>`;
        } else if (st.awaitingManual) {
          html =
            `${modelBtnHtml}<button type="button" class="kd-thought-tab" data-kd-th-act="translate-now" title="翻译此思考块">翻译</button>`;
        }
      } else {
        let prefix = modelBtnHtml;
        if (st.updating) {
          prefix += '<span class="kd-thought-ctrl-state loading">翻译中…</span>';
        } else if (st.status === 'error') {
          prefix += `<button type="button" class="kd-thought-tab err" data-kd-th-act="retry" title="${esc(st.errorMsg || '重试')}">重试</button>`;
        } else if (st.awaitingManual) {
          prefix +=
            '<button type="button" class="kd-thought-tab" data-kd-th-act="translate-now" title="翻译新增思考内容">翻译</button>';
        }
        const trTitle = st.modelLabel ? ` title="由 ${esc(st.modelLabel)} 翻译"` : '';
        html =
          prefix +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'translated' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="translated"${trTitle}>译文</button>` +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'bilingual' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="bilingual">双语</button>` +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'original' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="original">原文</button>`;
      }
      ctrlEl.innerHTML = html;
    }

    function getOrCreateTransWrap(scrollDiv) {
      let wrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.setAttribute(THOUGHT_ATTR, '1');
        wrap.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        wrap.className = 'kd-thought-trans-wrap';
        const bodyEl = document.createElement('div');
        bodyEl.className = 'kd-thought-body';
        wrap.appendChild(bodyEl);
        scrollDiv.appendChild(wrap);
      } else {
        wrap.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');
      }
      activeThoughtScrolls.add(scrollDiv);
      let bodyEl = Array.from(wrap.children || []).find((c) => c && c.classList?.contains('kd-thought-body'));
      if (!bodyEl) {
        bodyEl = document.createElement('div');
        bodyEl.className = 'kd-thought-body';
        wrap.appendChild(bodyEl);
      }
      return { wrap, bodyEl };
    }

    function patchThoughtBody(bodyEl, blocks, st) {
      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const items = [];
      for (const b of blocks) {
        if (b.type === 'pre') {
          items.push({
            tag: 'PRE',
            cls: 'kd-th-pre',
            segKey: `pre\u0000${b.raw}`,
            isText: true,
            content: b.raw,
          });
          continue;
        }
        const needsTrans = blockNeedsTranslation(b.text);
        const tr = needsTrans ? getCachedThoughtBlock(b.text, engine, scope) : null;
        const isPending = needsTrans && tr === null && Boolean(st.updating);
        const rawDisplay = String(tr !== null ? tr : b.text);
        const segParts = rawDisplay.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
        const parts = segParts.length ? segParts : [rawDisplay];
        const tag = b.type === 'quote' ? 'BLOCKQUOTE' : b.type === 'h' || b.type === 'li' ? 'DIV' : 'P';
        const baseCls =
          b.type === 'h' ? 'kd-th-h' : b.type === 'li' ? 'kd-th-li' : b.type === 'quote' ? 'kd-th-quote' : 'kd-th-p';
        const cls = isPending ? `${baseCls} kd-th-pending` : baseCls;
        const codesKey = Array.isArray(b.codes) && b.codes.length ? `\u0000C:${b.codes.join('\u0001')}` : '';
        for (let pIdx = 0; pIdx < parts.length; pIdx++) {
          const partText = parts[pIdx];
          const displayHtml = formatTranslatedInlineHtml(partText, b.codes);
          const statePrefix = tr !== null ? `T:${partText}` : isPending ? `P:${partText}` : `O:${partText}`;
          const segKey = `${scope}\u0000${b.type}\u0000${pIdx}\u0000${statePrefix}${codesKey}`;
          items.push({
            tag,
            cls,
            segKey,
            isText: false,
            content: displayHtml,
          });
        }
      }

      const existingNodes = Array.from(bodyEl.children || []);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const cur = existingNodes[i];
        if (cur && cur.tagName === item.tag && cur.dataset && cur.dataset.kdSegKey === item.segKey) {
          continue;
        }
        if (cur && cur.tagName === item.tag) {
          const prevKey = cur.dataset ? String(cur.dataset.kdSegKey || '') : '';
          const becameTranslated = prevKey.includes('\u0000P:') && item.segKey.includes('\u0000T:');
          cur.className = becameTranslated ? `${item.cls} kd-th-reveal` : item.cls;
          if (!cur.dataset) cur.dataset = {};
          cur.dataset.kdSegKey = item.segKey;
          if (item.isText) cur.textContent = item.content;
          else cur.innerHTML = item.content;
        } else {
          const el = document.createElement(item.tag.toLowerCase());
          el.className = item.cls;
          if (!el.dataset) el.dataset = {};
          el.dataset.kdSegKey = item.segKey;
          if (item.isText) el.textContent = item.content;
          else el.innerHTML = item.content;
          if (cur) {
            bodyEl.insertBefore(el, cur);
            cur.remove();
            existingNodes[i] = el;
          } else {
            bodyEl.appendChild(el);
          }
        }
      }

      const afterChildren = Array.from(bodyEl.children || []);
      for (let i = afterChildren.length - 1; i >= items.length; i--) {
        afterChildren[i].remove();
      }
    }

    function renderThoughtOverlay(container, scrollDiv, innerBox, st) {
      ensureThoughtTranslateStyles();
      renderThoughtCtrl(container, scrollDiv, innerBox, st);

      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      const hasAnyTranslated = blocks.some(
        (b) =>
          b.type !== 'pre' &&
          blockNeedsTranslation(b.text) &&
          getCachedThoughtBlock(b.text, engine, scope) !== null
      );
      const existingWrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];

      if (!hasAnyTranslated) {
        for (const origNode of origNodes) {
          if (origNode.classList) {
            origNode.classList.remove(THOUGHT_ORIG_HIDDEN_CLS);
          }
        }
        if (existingWrap) {
          existingWrap.style.display = 'none';
          existingWrap.style.minHeight = '';
        }
        return;
      }

      const prevScrollTop = typeof scrollDiv.scrollTop === 'number' ? scrollDiv.scrollTop : null;
      if (st.viewMode === 'translated') {
        sampleOrigMetrics(scrollDiv, innerBox, st);
      }

      const effectiveHideOriginal = hasAnyTranslated && st.viewMode === 'translated';
      const { wrap, bodyEl } = getOrCreateTransWrap(scrollDiv);

      if (st.origStyle) {
        if (st.origStyle.paddingLeft) wrap.style.paddingLeft = st.origStyle.paddingLeft;
        if (st.origStyle.fontSize) wrap.style.fontSize = st.origStyle.fontSize;
        if (st.origStyle.lineHeight) wrap.style.lineHeight = st.origStyle.lineHeight;
      }
      wrap.style.minHeight = effectiveHideOriginal && st.lockedMinHeight > 0 ? `${st.lockedMinHeight}px` : '';
      if (wrap.classList) {
        wrap.classList.toggle('kd-bilingual', st.viewMode === 'bilingual');
      }

      if (st.viewMode === 'original') {
        wrap.style.display = 'none';
      } else {
        wrap.style.display = '';
        patchThoughtBody(bodyEl, blocks, st);
      }

      for (const origNode of origNodes) {
        if (origNode.classList) {
          origNode.classList.toggle(THOUGHT_ORIG_HIDDEN_CLS, effectiveHideOriginal);
        }
      }
      if (prevScrollTop !== null && scrollDiv.scrollTop !== prevScrollTop) {
        scrollDiv.scrollTop = prevScrollTop;
      }
    }

    function restoreThoughtPanelToOriginal(scrollDiv) {
      if (!scrollDiv) return;
      for (const origNode of getThoughtOrigNodes(scrollDiv)) {
        if (origNode && origNode.classList) {
          origNode.classList.remove(THOUGHT_ORIG_HIDDEN_CLS);
        }
      }
      const wrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      if (wrap) {
        wrap.style.display = 'none';
        wrap.style.minHeight = '';
      }
      const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
      if (st) {
        if (st.streamTimer) {
          clearTimeout(st.streamTimer);
          st.streamTimer = null;
        }
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
        removeThoughtCtrl(st);
        st.reqSeq++;
        st.updating = false;
        st.dirtyWhileUpdating = false;
        st.partialDeferred = false;
        st.lastTailText = '';
        st.lastTailChangedAt = 0;
        st.awaitingManual = false;
        st.signature = '';
        st.lockedMinHeight = 0;
      }
    }

    function applyThoughtAutoTranslateState() {
      const curEngine = getThoughtTranslateEngine();
      const curScope = getThoughtCacheScope(curEngine);
      const cfgChanged = Boolean(lastThoughtScopeKey && lastThoughtScopeKey !== curScope);
      lastThoughtScopeKey = curScope;

      if (!isThoughtAutoTranslateEnabled()) {
        closeThoughtModelMenu();
        for (const scrollDiv of Array.from(activeThoughtScrolls)) {
          if (!scrollDiv.isConnected) {
            const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
            if (st) removeThoughtCtrl(st);
            activeThoughtScrolls.delete(scrollDiv);
            continue;
          }
          restoreThoughtPanelToOriginal(scrollDiv);
        }
      } else {
        if (cfgChanged) {
          for (const scrollDiv of Array.from(activeThoughtScrolls)) {
            const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
            if (st) {
              st.signature = '';
              st.modelLabel = '';
              st.awaitingManual = false;
              st.status = 'idle';
            }
          }
        }
        scheduleThoughtScan(cfgChanged ? 10 : 60);
      }
    }

    async function processThoughtPanel(
      container,
      scrollDiv,
      innerBox,
      btn,
      { force = false, fromDebounce = false, manualTrigger = false } = {}
    ) {
      if (!isThoughtAutoTranslateEnabled()) {
        restoreThoughtPanelToOriginal(scrollDiv);
        return;
      }
      if (!btn || btn.getAttribute?.('aria-expanded') !== 'true') {
        restoreThoughtPanelToOriginal(scrollDiv);
        return;
      }
      const st = getPanelState(scrollDiv);
      st.container = container;
      st.lastBtn = btn;
      activeThoughtScrolls.add(scrollDiv);
      scrollDiv.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');

      const scheduleStreamRetry = (delayMs) => {
        if (st.streamTimer) return;
        st.streamTimer = setTimeout(() => {
          st.streamTimer = null;
          if (!scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
          const freshOrig = getThoughtOrigNodes(scrollDiv);
          if (!freshOrig.length) return;
          const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
          void processThoughtPanel(container, scrollDiv, freshInner, btn, { fromDebounce: true, manualTrigger });
        }, delayMs);
      };

      const getTailSettleMs = (txt) => (/[.!?。！？:：)\]"'”’]\s*$/.test(String(txt || '')) ? 650 : 1150);

      const scheduleTailSettle = (delayMs) => {
        if (st.tailTimer) return;
        st.tailTimer = setTimeout(() => {
          st.tailTimer = null;
          if (!scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
          const freshOrig = getThoughtOrigNodes(scrollDiv);
          if (!freshOrig.length) return;
          const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
          void processThoughtPanel(container, scrollDiv, freshInner, btn, { fromDebounce: true, manualTrigger });
        }, delayMs);
      };

      const blocks = extractThoughtBlocks(innerBox);
      if (!blocks.length || !shouldTranslateBlocks(blocks)) {
        return;
      }

      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const textItems = blocks.filter((b) => b.type !== 'pre').map((b) => b.text);
      const translatableItems = textItems.filter((t) => blockNeedsTranslation(t));
      const tailText = textItems.length >= 2 ? textItems[textItems.length - 1] : '';
      if (tailText !== st.lastTailText) {
        st.lastTailText = tailText;
        st.lastTailChangedAt = Date.now();
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
      }
      const btnText = getThoughtTriggerLabel(btn);
      const isStreaming = THOUGHT_STREAMING_RE.test(btnText);
      const signature = `${scope}\u0000${isStreaming ? 'S' : 'F'}\u0000${textItems.join('\n\u0000\n')}`;
      if (
        !force &&
        !manualTrigger &&
        !st.partialDeferred &&
        signature === st.signature &&
        (st.status === 'ready' || st.updating)
      ) {
        return;
      }

      if (st.updating && !force && !manualTrigger) {
        st.lastBlocks = blocks;
        st.dirtyWhileUpdating = true;
        const hasAnyCached = blocks.some(
          (b) =>
            b.type !== 'pre' &&
            blockNeedsTranslation(b.text) &&
            getCachedThoughtBlock(b.text, engine, scope) !== null
        );
        if (hasAnyCached) {
          renderThoughtOverlay(container, scrollDiv, innerBox, st);
        }
        return;
      }

      st.lastBlocks = blocks;
      const missingSet = new Set();
      for (const t of translatableItems) {
        if (t && getCachedThoughtBlock(t, engine, scope) === null) missingSet.add(t);
      }

      // 全部命中当前模型/引擎缓存：0ms 同步渲染
      if (missingSet.size === 0) {
        if (st.streamTimer) {
          clearTimeout(st.streamTimer);
          st.streamTimer = null;
        }
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
        st.followUpTries = 0;
        st.dirtyWhileUpdating = false;
        st.partialDeferred = false;
        st.signature = signature;
        st.updating = false;
        st.awaitingManual = false;
        st.status = 'ready';
        st.errorMsg = '';
        renderThoughtOverlay(container, scrollDiv, innerBox, st);
        return;
      }

      // 只要处于展开状态均自动翻译；流式阶段优先翻已定型段，若仅剩末段且已静默停笔达到收敛阈值则立即补译末段
      let targetItems = Array.from(missingSet);
      if (isStreaming && !force) {
        if (textItems.length >= 2) {
          const settledItems = textItems.slice(0, -1).filter((t) => blockNeedsTranslation(t));
          const settledMissing = [];
          const seenSettled = new Set();
          for (const t of settledItems) {
            if (t && !seenSettled.has(t) && getCachedThoughtBlock(t, engine, scope) === null) {
              seenSettled.add(t);
              settledMissing.push(t);
            }
          }
          if (settledMissing.length === 0) {
            if (!tailText || !missingSet.has(tailText)) {
              st.partialDeferred = false;
              return;
            }
            const settleMs = getTailSettleMs(tailText);
            const idleMs = Date.now() - (st.lastTailChangedAt || 0);
            if (idleMs < settleMs) {
              st.partialDeferred = true;
              scheduleTailSettle(Math.max(120, settleMs - idleMs));
              return;
            }
            targetItems = [tailText];
          } else {
            if (!fromDebounce) {
              scheduleStreamRetry(150);
              return;
            }
            targetItems = settledMissing;
          }
        } else if (!fromDebounce) {
          scheduleStreamRetry(700);
          return;
        }
      }

      if (st.streamTimer) {
        clearTimeout(st.streamTimer);
        st.streamTimer = null;
      }
      if (st.tailTimer) {
        clearTimeout(st.tailTimer);
        st.tailTimer = null;
      }
      if (st.abortController) {
        try {
          st.abortController.abort();
        } catch (_e) {}
      }
      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      st.abortController = abortCtrl;
      st.signature = signature;
      st.partialDeferred = targetItems.length < missingSet.size;
      st.awaitingManual = false;
      st.dirtyWhileUpdating = false;
      st.updating = true;
      st.errorMsg = '';
      const mySeq = ++st.reqSeq;
      renderThoughtOverlay(container, scrollDiv, innerBox, st);

      try {
        const res = await requestThoughtTranslation(targetItems, {
          signal: abortCtrl ? abortCtrl.signal : null,
          isCancelled: () => mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled(),
          onPartial: (pairs, meta) => {
            if (mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
            for (const p of pairs) {
              if (p && typeof p.dst === 'string' && p.dst.trim() && !isUntranslatedThoughtEcho(p.src, p.dst)) {
                setCachedThoughtBlock(p.src, p.dst, engine, scope);
              }
            }
            if (meta?.modelLabel) st.modelLabel = String(meta.modelLabel);
            renderThoughtOverlay(container, scrollDiv, innerBox, st);
          },
        });
        if (mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        const usedEngine = res?.engine === 'google' ? 'google' : engine;
        const usedScope = usedEngine === engine ? scope : getThoughtCacheScope(usedEngine);
        const translatedList = Array.isArray(res?.translations) ? res.translations : [];
        for (let i = 0; i < targetItems.length; i++) {
          if (
            typeof translatedList[i] === 'string' &&
            translatedList[i].trim() &&
            !isUntranslatedThoughtEcho(targetItems[i], translatedList[i])
          ) {
            setCachedThoughtBlock(targetItems[i], translatedList[i], usedEngine, usedScope);
          }
        }
        st.updating = false;
        st.status = 'ready';
        st.errorMsg = '';
        if (res?.modelLabel) st.modelLabel = String(res.modelLabel);
        st.dirtyWhileUpdating = false;

        const freshOrigAfter = getThoughtOrigNodes(scrollDiv);
        const freshInnerAfter =
          freshOrigAfter.length > 0 ? (freshOrigAfter.length === 1 ? freshOrigAfter[0] : freshOrigAfter) : innerBox;
        const latestBlocks = extractThoughtBlocks(freshInnerAfter);
        st.lastBlocks = latestBlocks;
        renderThoughtOverlay(container, scrollDiv, freshInnerAfter, st);

        const latestHasMissing = latestBlocks.some(
          (b) =>
            b.type !== 'pre' &&
            blockNeedsTranslation(b.text) &&
            getCachedThoughtBlock(b.text, usedEngine, usedScope) === null
        );
        const latestBtnText = getThoughtTriggerLabel(btn);
        const latestStreaming = THOUGHT_STREAMING_RE.test(latestBtnText);
        const latestTextItems = latestBlocks.filter((b) => b.type !== 'pre').map((b) => b.text);
        const latestTailText = latestTextItems.length >= 2 ? latestTextItems[latestTextItems.length - 1] : '';
        if (latestTailText !== st.lastTailText) {
          st.lastTailText = latestTailText;
          st.lastTailChangedAt = Date.now();
        }
        const latestSettledItems =
          latestStreaming && latestTextItems.length >= 2
            ? latestTextItems.slice(0, -1).filter((t) => blockNeedsTranslation(t))
            : latestTextItems.filter((t) => blockNeedsTranslation(t));
        const latestHasSettledMissing = latestSettledItems.some(
          (t) => getCachedThoughtBlock(t, usedEngine, usedScope) === null
        );

        if (!latestStreaming && latestHasMissing && (st.followUpTries || 0) < 3) {
          st.partialDeferred = false;
          st.followUpTries = (st.followUpTries || 0) + 1;
          st.signature = '';
          setTimeout(() => {
            if (scrollDiv.isConnected && isThoughtAutoTranslateEnabled()) {
              const freshOrig = getThoughtOrigNodes(scrollDiv);
              if (!freshOrig.length) return;
              const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
              void processThoughtPanel(container, scrollDiv, freshInner, btn, { manualTrigger: true });
            }
          }, 60);
        } else if (latestStreaming && latestHasSettledMissing) {
          st.partialDeferred = true;
          st.followUpTries = 0;
          if (!st.streamTimer) {
            scheduleStreamRetry(150);
          }
        } else if (latestStreaming && latestHasMissing) {
          st.partialDeferred = true;
          st.followUpTries = 0;
          if (latestTextItems.length >= 2) {
            const settleMs = getTailSettleMs(latestTailText);
            const remaining = Math.max(120, settleMs - (Date.now() - (st.lastTailChangedAt || 0)));
            scheduleTailSettle(remaining);
          } else if (!st.streamTimer) {
            scheduleStreamRetry(700);
          }
        } else {
          st.partialDeferred = false;
          st.followUpTries = 0;
        }
      } catch (err) {
        if (err && (err.aborted || err.name === 'AbortError')) return;
        if (mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        st.updating = false;
        st.dirtyWhileUpdating = false;
        st.status = 'error';
        st.errorMsg = err?.message || '翻译失败';
        renderThoughtOverlay(container, scrollDiv, innerBox, st);
      }
    }

    function scanExpandedThoughts() {
      for (const sd of Array.from(activeThoughtScrolls)) {
        const st = thoughtPanelStates && thoughtPanelStates.get(sd);
        const stillExpanded = Boolean(
          sd &&
            sd.isConnected &&
            st?.lastBtn &&
            st.lastBtn.isConnected &&
            st.lastBtn.getAttribute?.('aria-expanded') === 'true'
        );
        if (!stillExpanded) {
          if (st) {
            if (st.streamTimer) {
              clearTimeout(st.streamTimer);
              st.streamTimer = null;
            }
            if (st.tailTimer) {
              clearTimeout(st.tailTimer);
              st.tailTimer = null;
            }
            if (st.abortController) {
              try {
                st.abortController.abort();
              } catch (_e) {}
              st.abortController = null;
            }
            removeThoughtCtrl(st);
            st.reqSeq++;
            st.updating = false;
            st.dirtyWhileUpdating = false;
            st.partialDeferred = false;
            st.lastTailText = '';
            st.lastTailChangedAt = 0;
            // 复位呈现签名但保留译文缓存，再次展开同一复用 DOM 节点时 0ms 重建工具栏与译文
            st.signature = '';
          }
          activeThoughtScrolls.delete(sd);
        }
      }
      if (!isThoughtPrefsReady()) {
        void loadState({ force: true });
        return;
      }
      if (!isThoughtAutoTranslateEnabled()) return;
      const panels = findExpandedThoughtPanels();
      for (const { container, btn, scrollDiv, innerBox } of panels) {
        void processThoughtPanel(container, scrollDiv, innerBox, btn);
      }
    }

    function scheduleThoughtScan(delayMs = 60) {
      if (thoughtScanTimer) return;
      thoughtScanTimer = setTimeout(() => {
        thoughtScanTimer = null;
        scanExpandedThoughts();
      }, delayMs);
    }

    const domObserver = new MutationObserver((records) => {
      let needSync = false;
      let urgentTopbar = false;
      let needThought = false;
      let urgentThought = false;
      for (const r of records) {
        const rawTarget = r.target && r.target.nodeType === 3 ? r.target.parentElement : r.target;
        if (!rawTarget || isOwnNode(rawTarget)) continue;
        if (r.type === 'characterData') {
          if (activeThoughtScrolls.size > 0 && thoughtPanelStates) {
            for (const sd of activeThoughtScrolls) {
              const st = thoughtPanelStates.get(sd);
              const hit =
                (st?.container && typeof st.container.contains === 'function' && st.container.contains(rawTarget)) ||
                (typeof sd.contains === 'function' && sd.contains(rawTarget));
              if (hit) {
                needThought = true;
                break;
              }
            }
          }
          continue;
        }
        if (
          r.type === 'attributes' &&
          (r.attributeName === 'class' || r.attributeName === 'style') &&
          (activeThoughtScrolls.has(r.target) || (r.target.parentElement && activeThoughtScrolls.has(r.target.parentElement)))
        ) {
          continue;
        }
        if (r.type === 'childList') {
          const changed = [...Array.from(r.addedNodes || []), ...Array.from(r.removedNodes || [])];
          if (changed.length > 0 && changed.every((n) => isOwnNode(n))) continue;
        }
        const insideResp = typeof rawTarget.closest === 'function' && Boolean(rawTarget.closest('[data-testid="agent-response"]'));
        if (!insideResp) {
          needSync = true;
          if (r.type === 'childList' && r.addedNodes && r.addedNodes.length > 0) {
            for (const n of r.addedNodes) {
              if (
                n &&
                n.nodeType === 1 &&
                (n.tagName === 'HEADER' ||
                  n.matches?.('[data-testid="conversation-view"], [data-testid="conversation-header"]') ||
                  n.querySelector?.('header, [data-testid="conversation-header"]'))
              ) {
                urgentTopbar = true;
                break;
              }
            }
          }
        }
        if (r.type === 'attributes' && r.attributeName === 'aria-expanded') {
          needThought = true;
          urgentThought = true;
        } else if (r.type === 'childList') {
          needThought = true;
        }
      }
      if (urgentTopbar) {
        syncTopbarTriggers();
      } else if (needSync) {
        scheduleSync();
      }
      if (needThought) scheduleThoughtScan(urgentThought ? 20 : 60);
    });
    const startDomObserver = () => {
      const targetRoot = document.documentElement || document.body;
      if (!targetRoot) return;
      domObserver.observe(targetRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'data-cascade-id', 'data-testid', 'aria-expanded'],
      });
    };
    if (document.documentElement) {
      startDomObserver();
    } else {
      document.addEventListener('DOMContentLoaded', startDomObserver, { once: true });
    }

    function isInsideInteractiveUi(e) {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      for (const n of path) {
        if (!n || n === window || n === document) continue;
        if (n.id === 'kd-fw-win' || n.id === FLOAT_HOST_ID) return true;
        if (n.getAttribute && n.getAttribute(TOPBAR_HOST_ATTR)) return true;
        if (n.classList && n.classList.contains('tb-btn')) return true;
      }
      return false;
    }

    function handleOutsideDismiss(e) {
      if (activeThoughtMenuEl) {
        const t = e.target;
        const insideMenu = t === activeThoughtMenuEl || (typeof activeThoughtMenuEl.contains === 'function' && activeThoughtMenuEl.contains(t));
        const onAnchor = t && typeof t.closest === 'function' && t.closest('[data-kd-th-act="model-menu"]');
        if (!insideMenu && !onAnchor) closeThoughtModelMenu();
      }
      if (!floatOpen) return;
      if (isInsideInteractiveUi(e)) return;
      if (!floatGeo.pinned) {
        closeFloatingPanel();
      }
    }

    window.addEventListener('pointerdown', handleOutsideDismiss, true);
    window.addEventListener('mousedown', handleOutsideDismiss, true);
    window.addEventListener('blur', () => {
      closeThoughtModelMenu();
      if (floatOpen && !floatGeo.pinned) {
        closeFloatingPanel();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activeThoughtMenuEl) {
        closeThoughtModelMenu();
      }
      if (e.key === 'Escape' && floatOpen) {
        if (floatPanelCtrl && typeof floatPanelCtrl.closeOpenDropdowns === 'function' && floatPanelCtrl.closeOpenDropdowns()) {
          return;
        }
        closeFloatingPanel();
      }
    });

    let resizeRaf = 0;
    window.addEventListener('resize', () => {
      if (typeof requestAnimationFrame === 'function') {
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          syncTopbarTriggers();
          if (floatOpen) applyFloatGeo();
        });
      } else {
        syncTopbarTriggers();
        if (floatOpen) applyFloatGeo();
      }
    });

    // 订阅 CDP 运行态特性热变更：关闭/重新启用「标题栏快捷入口」均立即热同步，零刷新生效
    if (typeof window.__kupaOnFeaturesChange === 'function') {
      window.__kupaOnFeaturesChange(() => {
        syncTopbarTriggers();
        void loadState({ force: true });
      });
    }

    // 彻底移除 1000ms 定时调用 syncUi() 造成的同步布局回流；仅保留轻量状态轮询，即使顶栏暂时隐藏也能在侧栏重新启用后及时同步
    setInterval(() => {
      const now = Date.now();
      const interval = document.hidden ? 10000 : 2500;
      if (!pluginDisabled && now - lastFetchAt >= interval) {
        void loadState({ force: false });
      }
    }, 1000);

    if (document.readyState === 'loading') {
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          syncUi();
          scheduleThoughtScan(50);
          setTimeout(() => {
            if (!pluginDisabled) void loadFloatPanelAssets().catch(() => {});
          }, 350);
        },
        { once: true }
      );
    } else {
      syncUi();
      scheduleThoughtScan(50);
      setTimeout(() => {
        if (!pluginDisabled) void loadFloatPanelAssets().catch(() => {});
      }, 350);
    }

    document.addEventListener(
      'click',
      (e) => {
        const target = e.target;
        if (target && typeof target.closest === 'function' && target.closest(`[${THOUGHT_CTRL_ATTR}="1"]`)) {
          return;
        }
        const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
        if (!btn || !isThoughtTriggerButton(btn)) return;
        setTimeout(() => scanExpandedThoughts(), 30);
      },
      true
    );
  } catch (_err) {}
})();
