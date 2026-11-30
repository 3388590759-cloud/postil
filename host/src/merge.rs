//! F3-07 冲突合并：行级 Myers 差异算法 + 三方合并（以上次保存的版本为基准），无基准时回退二方对比。
//!
//! - 两边改的不是同一处（不重叠）或改成了完全相同的内容：自动合并；
//! - 两边改到同一处（重叠或在同一位置各自插入不同内容）：剥离首尾相同的收敛行后标为冲突块，
//!   由用户在界面里逐处选择“用我的 / 用磁盘的 / 两者都保留 / 手动编辑”；
//! - 全程保留每行原有的换行符（CRLF / LF / CR / 混合换行），满足 PRD 原则 2（不改写源码）。
use serde::{Deserialize, Serialize};
use std::cmp::min;

/// Myers 差异的最大编辑步数：超过后退回单块替换，保证超大完全重写的文件也不会卡顿或耗尽内存
const MAX_DIFF_D: usize = 2048;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineOut {
    pub text: String,
    pub eol: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Line<'a> {
    text: &'a str,
    eol: &'a str,
}

impl<'a> Line<'a> {
    fn to_out(self) -> LineOut {
        LineOut { text: self.text.to_string(), eol: self.eol.to_string() }
    }
}

/// 按 \r\n、\n、\r 切行，每行保留自己的行尾符；拼接所有 (text + eol) 逐字还原原文
fn split_lines(s: &str) -> Vec<Line<'_>> {
    if s.is_empty() {
        return Vec::new();
    }
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\r' if i + 1 < b.len() && b[i + 1] == b'\n' => {
                out.push(Line { text: &s[start..i], eol: "\r\n" });
                i += 2;
                start = i;
            }
            b'\r' => {
                out.push(Line { text: &s[start..i], eol: "\r" });
                i += 1;
                start = i;
            }
            b'\n' => {
                out.push(Line { text: &s[start..i], eol: "\n" });
                i += 1;
                start = i;
            }
            _ => i += 1,
        }
    }
    if start < b.len() {
        out.push(Line { text: &s[start..], eol: "" });
    }
    out
}

/// 文件里出现最多的换行符（没有换行符时按平台默认）
pub fn dominant_eol(s: &str) -> &'static str {
    let b = s.as_bytes();
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\r' if i + 1 < b.len() && b[i + 1] == b'\n' => {
                crlf += 1;
                i += 2;
            }
            b'\r' => {
                cr += 1;
                i += 1;
            }
            b'\n' => {
                lf += 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if crlf == 0 && lf == 0 && cr == 0 {
        return if cfg!(windows) { "\r\n" } else { "\n" };
    }
    if crlf >= lf && crlf >= cr {
        "\r\n"
    } else if lf >= cr {
        "\n"
    } else {
        "\r"
    }
}

/// 相对 base 的一段连续改动：base[base_start..base_end] 被替换成 side[side_start..side_end]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Edit {
    pub base_start: usize,
    pub base_end: usize,
    pub side_start: usize,
    pub side_end: usize,
}

/// 供快照复用的整行切片，保留混合行尾，拼接可还原原文。
pub(crate) fn exact_lines(s: &str) -> Vec<&str> {
    let mut pos = 0;
    split_lines(s).into_iter().map(|line| {
        let start = pos;
        pos += line.text.len() + line.eol.len();
        &s[start..pos]
    }).collect()
}

/// Myers O(ND) 行级差异（按行正文比对，忽略纯换行符差异）：返回按 base 顺序排列的改动区间
pub(crate) fn diff_lines(a: &[&str], b: &[&str]) -> Vec<Edit> {
    let n = a.len();
    let m = b.len();
    let mut pre = 0;
    let lim = min(n, m);
    while pre < lim && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0;
    while suf < lim - pre && a[n - 1 - suf] == b[m - 1 - suf] {
        suf += 1;
    }
    let a_mid = &a[pre..n - suf];
    let b_mid = &b[pre..m - suf];
    let nm = a_mid.len();
    let mm = b_mid.len();
    if nm == 0 && mm == 0 {
        return Vec::new();
    }
    if nm == 0 || mm == 0 {
        return vec![Edit { base_start: pre, base_end: pre + nm, side_start: pre, side_end: pre + mm }];
    }

    let max_d = min(nm + mm, MAX_DIFF_D);
    let mut trace: Vec<Vec<u32>> = Vec::new();
    let mut found = false;

    for d in 0..=max_d {
        let mut cur = Vec::with_capacity(d + 1);
        for idx in 0..=d {
            let k = -(d as isize) + 2 * (idx as isize);
            let mut x = if d == 0 {
                0usize
            } else {
                let prev = &trace[d - 1];
                let prev_x = |kk: isize| -> usize { prev[((kk + (d as isize - 1)) / 2) as usize] as usize };
                if idx == 0 {
                    prev_x(k + 1)
                } else if idx == d {
                    prev_x(k - 1) + 1
                } else if prev_x(k - 1) < prev_x(k + 1) {
                    prev_x(k + 1)
                } else {
                    prev_x(k - 1) + 1
                }
            };
            let mut y = (x as isize - k) as usize;
            while x < nm && y < mm && a_mid[x] == b_mid[y] {
                x += 1;
                y += 1;
            }
            cur.push(x as u32);
            if x == nm && y == mm {
                found = true;
                break;
            }
        }
        trace.push(cur);
        if found {
            break;
        }
    }

    if !found {
        // 超过步数上限：回退成单块替换，不卡顿
        return vec![Edit { base_start: pre, base_end: pre + nm, side_start: pre, side_end: pre + mm }];
    }

    // 回溯出所有相等锚点 (a_start, b_start, len)
    let mut anchors: Vec<(usize, usize, usize)> = Vec::new();
    let mut x = nm;
    let mut y = mm;
    for d in (1..trace.len()).rev() {
        let prev = &trace[d - 1];
        let prev_x = |kk: isize| -> usize { prev[((kk + (d as isize - 1)) / 2) as usize] as usize };
        let k = x as isize - y as isize;
        let prev_k = if k == -(d as isize) || (k != d as isize && prev_x(k - 1) < prev_x(k + 1)) {
            k + 1
        } else {
            k - 1
        };
        let px = prev_x(prev_k);
        let py = (px as isize - prev_k) as usize;
        let mid_x = if prev_k == k + 1 { px } else { px + 1 };
        let mid_y = (mid_x as isize - k) as usize;
        if x > mid_x {
            anchors.push((pre + mid_x, pre + mid_y, x - mid_x));
        }
        x = px;
        y = py;
    }
    if x > 0 {
        anchors.push((pre, pre, x));
    }
    anchors.reverse();

    // 锚点之间的空隙就是改动区间
    let mut edits = Vec::new();
    let mut ca = pre;
    let mut cb = pre;
    for (ax, by, len) in anchors {
        if ax > ca || by > cb {
            edits.push(Edit { base_start: ca, base_end: ax, side_start: cb, side_end: by });
        }
        ca = ax + len;
        cb = by + len;
    }
    if pre + nm > ca || pre + mm > cb {
        edits.push(Edit { base_start: ca, base_end: pre + nm, side_start: cb, side_end: pre + mm });
    }
    edits
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStats {
    pub auto_ours: usize,
    pub auto_theirs: usize,
    pub auto_both: usize,
    pub conflicts: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeHunk {
    pub id: usize,
    /// equal：未改动 · ours：仅我修改（已自动合并） · theirs：仅磁盘修改（已自动合并） · both_same：两边改动一致（已自动合并） · conflict：冲突
    pub kind: &'static str,
    /// 各版本里的起始行号（从 1 开始）
    pub base_start: usize,
    pub ours_start: usize,
    pub theirs_start: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub base_lines: Vec<LineOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ours_lines: Vec<LineOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub theirs_lines: Vec<LineOut>,
    /// 非冲突块的自动合并结果（equal 块仅填充此项，避免三份重复传输）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub merged_lines: Vec<LineOut>,
}

#[derive(Debug, Clone)]
pub struct MergePlan {
    pub has_base: bool,
    pub default_eol: &'static str,
    pub stats: MergeStats,
    pub hunks: Vec<MergeHunk>,
}

/// 可定位到同一基准行时，正文与行尾分别进行三方比较。
fn merge_eol<'a>(base: &str, ours: &'a str, theirs: &'a str) -> Option<&'a str> {
    if ours == theirs || theirs == base { Some(ours) }
    else if ours == base { Some(theirs) }
    else { None }
}

fn to_outs(lines: &[Line<'_>]) -> Vec<LineOut> {
    lines.iter().map(|l| l.to_out()).collect()
}

/// 识别统一换行符：全部行尾一致时返回对应字符串，空文件或混合换行返回 None
fn uniform_eol(lines: &[Line<'_>]) -> Option<&'static str> {
    let mut seen: Option<&'static str> = None;
    for l in lines {
        let e = match l.eol {
            "\r\n" => "\r\n",
            "\n" => "\n",
            "\r" => "\r",
            _ => continue,
        };
        match seen {
            None => seen = Some(e),
            Some(prev) if prev != e => return None,
            _ => {}
        }
    }
    seen
}

/// 计算三方合并方案；base 为 None 时回退二方对比（所有差异都标为冲突，绝不悄悄丢弃任何一方）
pub fn compute(base: Option<&str>, ours: &str, theirs: &str) -> MergePlan {
    let default_eol = (!theirs.is_empty())
        .then_some(theirs)
        .or_else(|| base.filter(|s| !s.is_empty()))
        .map(dominant_eol)
        .unwrap_or_else(|| dominant_eol(ours));
    match base {
        Some(b) => compute_three_way(b, ours, theirs, default_eol),
        None => compute_two_way(ours, theirs, default_eol),
    }
}

/// 正文已经对齐的区间仍可能有行尾冲突。只把真正需要选择的连续行切成冲突块。
fn push_context(hunks: &mut Vec<MergeHunk>, base: Option<&[Line<'_>]>, ours: &[Line<'_>],
                theirs: &[Line<'_>], starts: (usize, usize, usize)) {
    let (bs, os, ts) = starts;
    let eol = |i: usize| match base {
        Some(lines) => merge_eol(lines[i].eol, ours[i].eol, theirs[i].eol),
        None => (ours[i].eol == theirs[i].eol).then_some(ours[i].eol),
    };
    let mut i = 0;
    while i < ours.len() {
        let start = i;
        let conflict = eol(i).is_none();
        i += 1;
        while i < ours.len() && eol(i).is_none() == conflict { i += 1; }
        let merged = if conflict { Vec::new() } else {
            (start..i).map(|k| LineOut { text: ours[k].text.into(), eol: eol(k).unwrap().into() }).collect()
        };
        hunks.push(MergeHunk {
            id: hunks.len(), kind: if conflict { "conflict" } else { "equal" },
            base_start: bs + start + 1, ours_start: os + start + 1, theirs_start: ts + start + 1,
            base_lines: Vec::new(),
            ours_lines: if conflict { to_outs(&ours[start..i]) } else { Vec::new() },
            theirs_lines: if conflict { to_outs(&theirs[start..i]) } else { Vec::new() },
            merged_lines: merged,
        });
    }
}

fn compute_two_way(ours_str: &str, theirs_str: &str, default_eol: &'static str) -> MergePlan {
    let ours = split_lines(ours_str);
    let theirs = split_lines(theirs_str);
    let ot: Vec<_> = ours.iter().map(|l| l.text).collect();
    let tt: Vec<_> = theirs.iter().map(|l| l.text).collect();
    let edits = diff_lines(&ot, &tt);

    let mut hunks = Vec::new();
    let mut stats = MergeStats { auto_ours: 0, auto_theirs: 0, auto_both: 0, conflicts: 0 };
    let mut o_pos = 0usize;
    let mut t_pos = 0usize;

    let push_equal = |hunks: &mut Vec<MergeHunk>, o_s: usize, o_e: usize, t_s: usize, t_e: usize| {
        push_context(hunks, None, &ours[o_s..o_e], &theirs[t_s..t_e], (0, o_s, t_s));
    };

    for e in edits {
        push_equal(&mut hunks, o_pos, e.base_start, t_pos, e.side_start);
        hunks.push(MergeHunk {
            id: hunks.len(),
            kind: "conflict",
            base_start: 1,
            ours_start: e.base_start + 1,
            theirs_start: e.side_start + 1,
            base_lines: Vec::new(),
            ours_lines: to_outs(&ours[e.base_start..e.base_end]),
            theirs_lines: to_outs(&theirs[e.side_start..e.side_end]),
            merged_lines: Vec::new(),
        });
        o_pos = e.base_end;
        t_pos = e.side_end;
    }
    push_equal(&mut hunks, o_pos, ours.len(), t_pos, theirs.len());
    stats.conflicts = hunks.iter().filter(|h| h.kind == "conflict").count();
    MergePlan { has_base: false, default_eol, stats, hunks }
}

fn compute_three_way(base_str: &str, ours_str: &str, theirs_str: &str, default_eol: &'static str) -> MergePlan {
    let base = split_lines(base_str);
    let mut ours = split_lines(ours_str);
    let theirs = split_lines(theirs_str);
    let disk_conversion = uniform_eol(&base).zip(uniform_eol(&theirs)).filter(|(old, new)| old != new);
    if let Some((old, new)) = disk_conversion {
        for line in &mut ours {
            if line.eol == old { line.eol = new; }
        }
    }
    let bt: Vec<&str> = base.iter().map(|l| l.text).collect();
    let ot: Vec<&str> = ours.iter().map(|l| l.text).collect();
    let tt: Vec<&str> = theirs.iter().map(|l| l.text).collect();

    let eo = diff_lines(&bt, &ot);
    let et = diff_lines(&bt, &tt);

    let mut hunks: Vec<MergeHunk> = Vec::new();
    let mut stats = MergeStats { auto_ours: 0, auto_theirs: 0, auto_both: 0, conflicts: 0 };

    let mut b_pos = 0usize;
    let mut o_pos = 0usize;
    let mut t_pos = 0usize;
    let mut oi = 0usize;
    let mut ti = 0usize;

    let push_equal = |hunks: &mut Vec<MergeHunk>, bs: usize, be: usize, os: usize, ts: usize| {
        let len = be - bs;
        push_context(hunks, Some(&base[bs..be]), &ours[os..os + len], &theirs[ts..ts + len], (bs, os, ts));
    };

    while oi < eo.len() || ti < et.len() {
        let next_o = eo.get(oi).map(|e| e.base_start);
        let next_t = et.get(ti).map(|e| e.base_start);
        let start = match (next_o, next_t) {
            (Some(a), Some(b)) => min(a, b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };

        if start > b_pos {
            let gap = start - b_pos;
            push_equal(&mut hunks, b_pos, start, o_pos, t_pos);
            b_pos += gap;
            o_pos += gap;
            t_pos += gap;
        }

        // 在同一 base 位置上，如果仅一方是纯插入、另一方是从该行起的非空修改/删除，
        // 先独立处理纯插入（插在该行之前），下一轮再处理该行的修改/删除，避免把“前面插一段 + 改下一行”误判成冲突
        let o_ins_here = eo.get(oi).is_some_and(|e| e.base_start == start && e.base_end == start);
        let t_ins_here = et.get(ti).is_some_and(|e| e.base_start == start && e.base_end == start);

        if o_ins_here && !t_ins_here {
            let e = eo[oi];
            oi += 1;
            let o_slice = &ours[o_pos..e.side_end];
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "ours",
                base_start: b_pos + 1,
                ours_start: o_pos + 1,
                theirs_start: t_pos + 1,
                base_lines: Vec::new(),
                ours_lines: to_outs(o_slice),
                theirs_lines: Vec::new(),
                merged_lines: to_outs(o_slice),
            });
            stats.auto_ours += 1;
            o_pos = e.side_end;
            continue;
        }
        if t_ins_here && !o_ins_here {
            let e = et[ti];
            ti += 1;
            let t_slice = &theirs[t_pos..e.side_end];
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "theirs",
                base_start: b_pos + 1,
                ours_start: o_pos + 1,
                theirs_start: t_pos + 1,
                base_lines: Vec::new(),
                ours_lines: Vec::new(),
                theirs_lines: to_outs(t_slice),
                merged_lines: to_outs(t_slice),
            });
            stats.auto_theirs += 1;
            t_pos = e.side_end;
            continue;
        }

        // 收集从 start 起相互重叠的改动簇
        let mut end = start;
        let mut has_o = false;
        let mut has_t = false;
        let mut o_end = o_pos;
        let mut t_end = t_pos;

        if o_ins_here && t_ins_here {
            // 两边在同一位置各自插入
            has_o = true;
            has_t = true;
            o_end = eo[oi].side_end;
            t_end = et[ti].side_end;
            oi += 1;
            ti += 1;
        } else {
            // 至少一方是非空区间 [start, e)
            if eo.get(oi).is_some_and(|e| e.base_start == start) {
                has_o = true;
                end = end.max(eo[oi].base_end);
                o_end = eo[oi].side_end;
                oi += 1;
            }
            if et.get(ti).is_some_and(|e| e.base_start == start) {
                has_t = true;
                end = end.max(et[ti].base_end);
                t_end = et[ti].side_end;
                ti += 1;
            }
            // 只要另一方还有改动严格落在 [start, end) 内（base_start < end），继续扩张簇
            loop {
                let mut grew = false;
                while let Some(e) = eo.get(oi) {
                    if e.base_start < end {
                        has_o = true;
                        end = end.max(e.base_end);
                        o_end = e.side_end;
                        oi += 1;
                        grew = true;
                    } else {
                        break;
                    }
                }
                while let Some(e) = et.get(ti) {
                    if e.base_start < end {
                        has_t = true;
                        end = end.max(e.base_end);
                        t_end = e.side_end;
                        ti += 1;
                        grew = true;
                    } else {
                        break;
                    }
                }
                if !grew {
                    break;
                }
            }
            // 补齐簇尾部没被改动的映射长度：未参与扩展的一方按 base 剩余行推进
            let o_covered_base = if has_o { eo[oi - 1].base_end } else { start };
            let t_covered_base = if has_t { et[ti - 1].base_end } else { start };
            o_end += end - o_covered_base;
            t_end += end - t_covered_base;
        }

        let b_slice = &base[b_pos..end];
        let o_slice = &ours[o_pos..o_end];
        let t_slice = &theirs[t_pos..t_end];

        // 保留独立的行尾修改。行数变化且另一侧也改了行尾时，映射有歧义，交给用户选择。
        let aligned = b_slice.len() == o_slice.len() && b_slice.len() == t_slice.len();
        let mut local;
        let mut disk;
        let mut eol_conflict = false;
        let (o_slice, t_slice) = if aligned && o_slice.iter().zip(t_slice).any(|(o,t)| o.eol != t.eol) {
            local = o_slice.to_vec();
            disk = t_slice.to_vec();
            for ((o, t), b) in local.iter_mut().zip(&mut disk).zip(b_slice) {
                if let Some(eol) = merge_eol(b.eol, o.eol, t.eol) {
                    o.eol = eol;
                    t.eol = eol;
                } else {
                    eol_conflict = true;
                    if o.text == b.text { o.text = t.text; }
                    else if t.text == b.text { t.text = o.text; }
                }
            }
            (local.as_slice(), disk.as_slice())
        } else {
            if !aligned {
                let unchanged = if !has_t { Some(t_slice) } else if !has_o { Some(o_slice) } else { None };
                eol_conflict = unchanged.is_some_and(|side| side.iter().zip(b_slice).any(|(line, original)| {
                    line.eol != original.eol && disk_conversion != Some((original.eol, line.eol))
                }));
            }
            (o_slice, t_slice)
        };
        if has_o && !has_t && !eol_conflict {
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "ours",
                base_start: b_pos + 1,
                ours_start: o_pos + 1,
                theirs_start: t_pos + 1,
                base_lines: to_outs(b_slice),
                ours_lines: to_outs(o_slice),
                theirs_lines: to_outs(t_slice),
                merged_lines: to_outs(o_slice),
            });
            stats.auto_ours += 1;
        } else if has_t && !has_o && !eol_conflict {
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "theirs",
                base_start: b_pos + 1,
                ours_start: o_pos + 1,
                theirs_start: t_pos + 1,
                base_lines: to_outs(b_slice),
                ours_lines: to_outs(o_slice),
                theirs_lines: to_outs(t_slice),
                merged_lines: to_outs(t_slice),
            });
            stats.auto_theirs += 1;
        } else if o_slice == t_slice && !eol_conflict {
            // 两边改成了完全一样的内容：自动合并，不算冲突
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "both_same",
                base_start: b_pos + 1,
                ours_start: o_pos + 1,
                theirs_start: t_pos + 1,
                base_lines: to_outs(b_slice),
                ours_lines: to_outs(o_slice),
                theirs_lines: to_outs(t_slice),
                merged_lines: to_outs(o_slice),
            });
            stats.auto_both += 1;
        } else {
            // 冲突块：剥离首尾两边改得完全一致的收敛行，只把真正不同的部分标成冲突
            let mut pre = 0;
            let lim = min(o_slice.len(), t_slice.len());
            while pre < lim && o_slice[pre] == t_slice[pre] {
                pre += 1;
            }
            let mut suf = 0;
            while suf < lim - pre && o_slice[o_slice.len() - 1 - suf] == t_slice[t_slice.len() - 1 - suf] {
                suf += 1;
            }
            if pre > 0 {
                hunks.push(MergeHunk {
                    id: hunks.len(),
                    kind: "both_same",
                    base_start: b_pos + 1,
                    ours_start: o_pos + 1,
                    theirs_start: t_pos + 1,
                    base_lines: Vec::new(),
                    ours_lines: to_outs(&o_slice[..pre]),
                    theirs_lines: to_outs(&t_slice[..pre]),
                    merged_lines: to_outs(&o_slice[..pre]),
                });
                stats.auto_both += 1;
            }
            let om = &o_slice[pre..o_slice.len() - suf];
            let tm = &t_slice[pre..t_slice.len() - suf];
            hunks.push(MergeHunk {
                id: hunks.len(),
                kind: "conflict",
                base_start: b_pos + 1,
                ours_start: o_pos + pre + 1,
                theirs_start: t_pos + pre + 1,
                base_lines: to_outs(b_slice),
                ours_lines: to_outs(om),
                theirs_lines: to_outs(tm),
                merged_lines: Vec::new(),
            });
            if suf > 0 {
                hunks.push(MergeHunk {
                    id: hunks.len(),
                    kind: "both_same",
                    base_start: end + 1,
                    ours_start: o_end - suf + 1,
                    theirs_start: t_end - suf + 1,
                    base_lines: Vec::new(),
                    ours_lines: to_outs(&o_slice[o_slice.len() - suf..]),
                    theirs_lines: to_outs(&t_slice[t_slice.len() - suf..]),
                    merged_lines: to_outs(&o_slice[o_slice.len() - suf..]),
                });
                stats.auto_both += 1;
            }
        }

        b_pos = end;
        o_pos = o_end;
        t_pos = t_end;
    }

    if b_pos < base.len() {
        push_equal(&mut hunks, b_pos, base.len(), o_pos, t_pos);
    }

    stats.conflicts = hunks.iter().filter(|h| h.kind == "conflict").count();
    MergePlan { has_base: true, default_eol, stats, hunks }
}

/// 按各冲突块的选择拼接最终文本（供单元测试验证，并与前端 assembleMergedText 保持一致）
#[cfg(test)]
pub fn assemble(plan: &MergePlan, choices: &std::collections::HashMap<usize, &str>) -> String {
    let mut lines: Vec<&LineOut> = Vec::new();
    for h in &plan.hunks {
        match h.kind {
            "equal" | "ours" | "theirs" | "both_same" => {
                lines.extend(h.merged_lines.iter());
            }
            "conflict" => match choices.get(&h.id).copied().unwrap_or("ours") {
                "ours" => lines.extend(h.ours_lines.iter()),
                "theirs" => lines.extend(h.theirs_lines.iter()),
                "both" => {
                    lines.extend(h.ours_lines.iter());
                    lines.extend(h.theirs_lines.iter());
                }
                "both_rev" => {
                    lines.extend(h.theirs_lines.iter());
                    lines.extend(h.ours_lines.iter());
                }
                _ => lines.extend(h.ours_lines.iter()),
            },
            _ => {}
        }
    }
    let mut out = String::new();
    let n = lines.len();
    for (i, l) in lines.iter().enumerate() {
        out.push_str(&l.text);
        if !l.eol.is_empty() {
            out.push_str(&l.eol);
        } else if i + 1 < n {
            out.push_str(plan.default_eol);
        }
    }
    out
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePrepareReq {
    pub path: String,
    pub base: Option<String>,
    pub ours: String,
    pub encoding: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePrepareRes {
    /// ready：已读取磁盘版本并算出合并方案 · deleted：磁盘上的文件已被删除或移走
    pub status: &'static str,
    pub has_base: bool,
    pub disk_hash: String,
    pub disk_text: String,
    pub disk_encoding: String,
    pub disk_bom: bool,
    pub disk_lossy: bool,
    pub disk_eol: String,
    pub default_eol: String,
    pub stats: MergeStats,
    pub hunks: Vec<MergeHunk>,
}

/// 读取当前磁盘版本并计算三方合并方案（占用时沿用 docs::check_doc 的 12 × 50ms 重试）
pub fn prepare(req: &MergePrepareReq) -> Result<MergePrepareRes, String> {
    let Some(doc) = crate::docs::read_merge_doc(&req.path, req.encoding.as_deref())? else {
        return Ok(MergePrepareRes {
            status: "deleted",
            has_base: req.base.is_some(),
            disk_hash: String::new(),
            disk_text: String::new(),
            disk_encoding: String::new(),
            disk_bom: false,
            disk_lossy: false,
            disk_eol: String::new(),
            default_eol: dominant_eol(&req.ours).to_string(),
            stats: MergeStats { auto_ours: 0, auto_theirs: 0, auto_both: 0, conflicts: 0 },
            hunks: Vec::new(),
        });
    };
    let plan = compute(req.base.as_deref(), &req.ours, &doc.text);
    Ok(MergePrepareRes {
        status: "ready",
        has_base: plan.has_base,
        disk_hash: doc.hash,
        disk_text: doc.text,
        disk_encoding: doc.encoding,
        disk_bom: doc.bom,
        disk_lossy: doc.lossy,
        disk_eol: doc.eol,
        default_eol: plan.default_eol.to_string(),
        stats: plan.stats,
        hunks: plan.hunks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn apply_edits(a: &[&str], b: &[&str], edits: &[Edit]) -> Vec<String> {
        let mut out = Vec::new();
        let mut pos = 0;
        for e in edits {
            out.extend(a[pos..e.base_start].iter().map(|s| s.to_string()));
            out.extend(b[e.side_start..e.side_end].iter().map(|s| s.to_string()));
            pos = e.base_end;
        }
        out.extend(a[pos..].iter().map(|s| s.to_string()));
        out
    }

    #[test]
    fn content_and_terminators_merge_independently() {
        let choices = std::collections::HashMap::new();
        for (base, local, disk, expected) in [
            ("A\nB", "A\nLOCAL", "A\nB\n", "A\nLOCAL\n"),
            ("A\nB\nC\n", "A\nX\nY\nC\n", "A\r\nB\r\nC\r\n", "A\r\nX\r\nY\r\nC\r\n"),
            ("A\nB\n", "A\nB", "A\nDISK\n", "A\nDISK"),
            ("A\nB", "A\nsame", "A\nsame\n", "A\nsame\n"),
            ("A\nB\nC", "A\nlocal\nC", "A\nB\r\nC", "A\nlocal\r\nC"),
        ] {
            let plan = compute(Some(base), local, disk);
            assert_eq!(plan.stats.conflicts, 0);
            assert_eq!(assemble(&plan, &choices), expected);
        }
        let plan = compute(Some("a\nb\n"), "a\rb\n", "a\r\nb\n");
        assert_eq!(plan.stats.conflicts, 1);
        let h = plan.hunks.iter().find(|h| h.kind == "conflict").unwrap();
        assert_eq!(assemble(&plan, &[(h.id, "theirs")].into()), "a\r\nb\n");
    }

    #[test]
    fn two_way_differences_include_empty_final_terminator() {
        let plan = compute(None, "same", "same\n");
        assert_eq!(plan.stats.conflicts, 1);
        assert_eq!(assemble(&plan, &[(0, "ours")].into()), "same");
        assert_eq!(assemble(&plan, &[(0, "theirs")].into()), "same\n");
    }

    #[test]
    fn split_lines_round_trips_all_eols() {
        for s in ["", "a", "a\n", "a\r\nb\nc\rd", "\r\n\n\r", "中文\r\n第二行\r\n"] {
            let lines = split_lines(s);
            let joined: String = lines.iter().flat_map(|l| [l.text, l.eol]).collect();
            assert_eq!(joined, s);
        }
    }

    #[test]
    fn myers_diff_reconstructs_target() {
        let cases = [
            (vec!["a", "b", "c"], vec!["a", "b", "c"]),
            (vec!["a", "b", "c"], vec!["a", "X", "c"]),
            (vec!["a", "b", "c"], vec!["0", "a", "b", "1", "c", "2"]),
            (vec!["a", "b", "c", "d", "e"], vec!["b", "d"]),
            (vec![], vec!["x", "y"]),
            (vec!["x", "y"], vec![]),
            (vec!["a", "b", "a", "b", "c"], vec!["b", "a", "c", "a", "b"]),
        ];
        for (a, b) in cases {
            let edits = diff_lines(&a, &b);
            let rebuilt = apply_edits(&a, &b, &edits);
            let want: Vec<String> = b.iter().map(|s| s.to_string()).collect();
            assert_eq!(rebuilt, want, "a={a:?}, b={b:?}, edits={edits:?}");
        }
    }

    #[test]
    fn three_way_auto_merges_non_overlapping_changes() {
        let base = "# 标题\r\n\r\n第一段原文。\r\n\r\n第二段原文。\r\n\r\n第三段原文。\r\n";
        let ours = "# 标题\r\n\r\n第一段用户改写。\r\n\r\n第二段原文。\r\n\r\n第三段原文。\r\n";
        let theirs = "# 标题\r\n\r\n第一段原文。\r\n\r\n第二段原文。\r\n\r\n第三段 AI 补充。\r\n";
        let p = compute(Some(base), ours, theirs);
        assert!(p.has_base);
        assert_eq!(p.stats.conflicts, 0);
        assert_eq!(p.stats.auto_ours, 1);
        assert_eq!(p.stats.auto_theirs, 1);
        assert_eq!(
            assemble(&p, &HashMap::new()),
            "# 标题\r\n\r\n第一段用户改写。\r\n\r\n第二段原文。\r\n\r\n第三段 AI 补充。\r\n"
        );
    }

    #[test]
    fn three_way_preserves_mixed_eols_and_no_trailing_newline() {
        let base = "a\r\nb\nc\r\nd";
        let ours = "a_mine\r\nb\nc\r\nd";
        let theirs = "a\r\nb\nc\r\nd_ai";
        let p = compute(Some(base), ours, theirs);
        assert_eq!(p.stats.conflicts, 0);
        assert_eq!(assemble(&p, &HashMap::new()), "a_mine\r\nb\nc\r\nd_ai");
    }

    #[test]
    fn three_way_handles_conflict_and_all_resolution_modes() {
        let base = "L1\nL2\nL3\n";
        let ours = "L1\nL2_mine\nL3\n";
        let theirs = "L1\nL2_ai\nL3\n";
        let p = compute(Some(base), ours, theirs);
        assert_eq!(p.stats.conflicts, 1);
        let cid = p.hunks.iter().find(|h| h.kind == "conflict").unwrap().id;
        assert_eq!(assemble(&p, &HashMap::from([(cid, "ours")])), "L1\nL2_mine\nL3\n");
        assert_eq!(assemble(&p, &HashMap::from([(cid, "theirs")])), "L1\nL2_ai\nL3\n");
        assert_eq!(assemble(&p, &HashMap::from([(cid, "both")])), "L1\nL2_mine\nL2_ai\nL3\n");
        assert_eq!(assemble(&p, &HashMap::from([(cid, "both_rev")])), "L1\nL2_ai\nL2_mine\nL3\n");
    }

    #[test]
    fn three_way_convergent_edit_is_not_a_conflict() {
        let base = "A\nB\nC\n";
        let ours = "A\nB2\nC\n";
        let theirs = "A\nB2\nC\n";
        let p = compute(Some(base), ours, theirs);
        assert_eq!(p.stats.conflicts, 0);
        assert_eq!(p.stats.auto_both, 1);
        assert_eq!(assemble(&p, &HashMap::new()), "A\nB2\nC\n");
    }

    #[test]
    fn three_way_peels_convergent_prefix_suffix_in_conflict() {
        let base = "# 标题\n旧内容\n结尾\n";
        let ours = "# 标题\n## 总结\n我的总结\n完毕\n结尾\n";
        let theirs = "# 标题\n## 总结\nAI 总结\n完毕\n结尾\n";
        let p = compute(Some(base), ours, theirs);
        assert_eq!(p.stats.conflicts, 1);
        assert_eq!(p.stats.auto_both, 2);
        let c = p.hunks.iter().find(|h| h.kind == "conflict").unwrap();
        assert_eq!(c.ours_lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), vec!["我的总结"]);
        assert_eq!(c.theirs_lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), vec!["AI 总结"]);
    }

    #[test]
    fn three_way_same_point_insertions_conflict_while_separate_insert_and_edit_merge() {
        // 同一位置各自插入不同内容 → 冲突
        let base = "A\nB\n";
        let ours = "A\nMINE\nB\n";
        let theirs = "A\nAI\nB\n";
        let p = compute(Some(base), ours, theirs);
        assert_eq!(p.stats.conflicts, 1);

        // 文末修改最后一行 + 另一方文末追加新行 → 自动合并
        let base2 = "# 标题\n正文\n";
        let ours2 = "# 标题\n正文（改）\n";
        let theirs2 = "# 标题\n正文\n新增第二段\n";
        let p2 = compute(Some(base2), ours2, theirs2);
        assert_eq!(p2.stats.conflicts, 0);
        assert_eq!(assemble(&p2, &HashMap::new()), "# 标题\n正文（改）\n新增第二段\n");

        // 两边在无末尾换行的最后一行冲突，选两者都保留时自动补换行，绝不拼成同一行
        let p3 = compute(Some("a\nb"), "a\nb_mine", "a\nb_ai");
        let cid = p3.hunks.iter().find(|h| h.kind == "conflict").unwrap().id;
        assert_eq!(assemble(&p3, &HashMap::from([(cid, "both")])), "a\nb_mine\nb_ai");
    }

    #[test]
    fn two_way_fallback_marks_all_differences_as_conflicts() {
        let p = compute(None, "A\nMINE\nC\n", "A\nDISK\nC\nEXTRA\n");
        assert!(!p.has_base);
        assert_eq!(p.stats.conflicts, 2);
        assert_eq!(p.stats.auto_ours, 0);
        assert_eq!(p.stats.auto_theirs, 0);
    }

    #[test]
    fn prepare_reads_disk_and_handles_deleted() {
        let d = std::env::temp_dir().join(format!("postil-merge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("m.md");
        let (gbk, _, _) = encoding_rs::GBK.encode("# 迁移方案\r\n\r\n第一段。\r\n\r\n第二段 AI 补充，足够长的中文便于自动识别编码。\r\n");
        std::fs::write(&f, &gbk).unwrap();
        let res = prepare(&MergePrepareReq {
            path: f.to_string_lossy().into(),
            base: Some("# 迁移方案\r\n\r\n第一段。\r\n\r\n第二段，足够长的中文便于自动识别编码。\r\n".into()),
            ours: "# 迁移方案\r\n\r\n第一段用户改写。\r\n\r\n第二段，足够长的中文便于自动识别编码。\r\n".into(),
            encoding: None,
        })
        .unwrap();
        assert_eq!(res.status, "ready");
        assert!(res.has_base);
        assert_eq!(res.stats.conflicts, 0);
        assert_eq!(res.stats.auto_ours, 1);
        assert_eq!(res.stats.auto_theirs, 1);
        assert!(res.disk_encoding == "GBK" || res.disk_encoding == "GB18030");
        assert_eq!(res.disk_eol, "CRLF");

        std::fs::remove_file(&f).unwrap();
        let gone = prepare(&MergePrepareReq {
            path: f.to_string_lossy().into(),
            base: Some("a".into()),
            ours: "b".into(),
            encoding: None,
        })
        .unwrap();
        assert_eq!(gone.status, "deleted");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn three_way_edge_cases_delete_vs_modify_overlap_and_empty() {
        // 一方删除、另一方修改同一行 → 必须冲突
        let p = compute(Some("a\nb\nc\n"), "a\nc\n", "a\nb_ai\nc\n");
        assert_eq!(p.stats.conflicts, 1);
        let cid = p.hunks.iter().find(|h| h.kind == "conflict").unwrap().id;
        assert_eq!(assemble(&p, &HashMap::from([(cid, "ours")])), "a\nc\n");
        assert_eq!(assemble(&p, &HashMap::from([(cid, "theirs")])), "a\nb_ai\nc\n");

        // 两边都删除了同一行 → 自动合并，不算冲突
        let p2 = compute(Some("a\nb\nc\n"), "a\nc\n", "a\nc\n");
        assert_eq!(p2.stats.conflicts, 0);
        assert_eq!(assemble(&p2, &HashMap::new()), "a\nc\n");

        // 交错重叠区间（[0..2] 与 [1..3]）→ 合并成单个冲突块
        let p3 = compute(Some("A\nB\nC\nD\n"), "X\nC\nD\n", "A\nY\nD\n");
        assert_eq!(p3.stats.conflicts, 1);
        let cid3 = p3.hunks.iter().find(|h| h.kind == "conflict").unwrap().id;
        assert_eq!(assemble(&p3, &HashMap::from([(cid3, "ours")])), "X\nC\nD\n");
        assert_eq!(assemble(&p3, &HashMap::from([(cid3, "theirs")])), "A\nY\nD\n");

        // 紧邻但不同的两行各自修改 → 自动合并
        let p4 = compute(Some("- 一\n- 二\n- 三\n"), "- 一（我改）\n- 二\n- 三\n", "- 一\n- 二（AI改）\n- 三\n");
        assert_eq!(p4.stats.conflicts, 0);
        assert_eq!(assemble(&p4, &HashMap::new()), "- 一（我改）\n- 二（AI改）\n- 三\n");

        // 空基准文件上两边各自写入不同内容 → 冲突
        let p5 = compute(Some(""), "我的新内容\n", "AI的新内容\n");
        assert_eq!(p5.stats.conflicts, 1);

        // 仅改文末换行 + 另一方改首行 → 保留文末换行变化
        let p6 = compute(Some("a\nb"), "a\nb\n", "A\nb");
        assert_eq!(p6.stats.conflicts, 0);
        assert_eq!(assemble(&p6, &HashMap::new()), "A\nb\n");

        // 超过 MAX_DIFF_D 的大规模重写 → 平滑回退，不崩溃且结果完整
        let big_a: Vec<String> = (0..2600).map(|i| format!("old-{i}")).collect();
        let big_b: Vec<String> = (0..2600).map(|i| format!("new-{i}")).collect();
        let sa = big_a.join("\n") + "\n";
        let sb = big_b.join("\n") + "\n";
        let p7 = compute(Some(&sa), &sb, &sa);
        assert_eq!(p7.stats.conflicts, 0);
        assert_eq!(assemble(&p7, &HashMap::new()), sb);

        // 原文件统一 LF，外部工具按统一 CRLF 重写并改了底部：合并结果保持统一 CRLF，不产生混合换行
        let p8 = compute(Some("a\nb\nc\n"), "a1\nb\nc\n", "a\r\nb\r\nc2\r\n");
        assert_eq!(p8.stats.conflicts, 0);
        assert_eq!(assemble(&p8, &HashMap::new()), "a1\r\nb\r\nc2\r\n");
    }
}
