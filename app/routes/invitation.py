"""
Digital wedding invitation routes (/undangan), inspired by fatkhurrohman.my.id,
with built-in SQLite persistence for RSVP/wishes & prayer likes and direct link
into the disposable guest camera.
"""

from datetime import datetime, timezone

from flask import Blueprint, jsonify, render_template, request

from app import limiter
from app.models import WeddingMeta, WeddingWish, db

invitation_bp = Blueprint("invitation", __name__)

DEFAULT_LIKES = 54
ALLOWED_ATTENDANCE = {"hadir", "ragu", "tidak_hadir"}
ALLOWED_PAX = {"1", "2", "3+"}


def _format_relative_time(dt):
    if not dt:
        return "Baru saja"
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    diff_sec = max(0, int((datetime.now(timezone.utc) - dt).total_seconds()))
    if diff_sec < 60:
        return "Baru saja"
    mins = diff_sec // 60
    if mins < 60:
        return f"{mins} menit lalu"
    hours = mins // 60
    if hours < 24:
        return f"{hours} jam lalu"
    days = hours // 24
    if days < 30:
        return f"{days} hari lalu"
    return dt.strftime("%d %b %Y")


def _get_likes_count():
    meta = db.session.get(WeddingMeta, "likes")
    if meta is None:
        return DEFAULT_LIKES
    try:
        return int(meta.value)
    except (TypeError, ValueError):
        return DEFAULT_LIKES


def _serialize_wish(wish):
    data = wish.to_dict()
    data["time"] = _format_relative_time(wish.created_at)
    return data


@invitation_bp.route("/undangan")
def index():
    guest_name = (
        request.args.get("to")
        or request.args.get("tamu")
        or request.args.get("u")
        or request.args.get("nama")
        or ""
    ).strip() or "Tamu Undangan"

    wishes = WeddingWish.query.order_by(WeddingWish.created_at.desc()).limit(100).all()
    likes = _get_likes_count()

    return render_template(
        "undangan.html",
        guest_name=guest_name,
        wishes=[_serialize_wish(w) for w in wishes],
        likes=likes,
    )


@invitation_bp.route("/undangan/wishes", methods=["GET"])
def list_wishes():
    wishes = WeddingWish.query.order_by(WeddingWish.created_at.desc()).limit(100).all()
    return jsonify(success=True, wishes=[_serialize_wish(w) for w in wishes])


@invitation_bp.route("/undangan/wishes", methods=["POST"])
@limiter.limit("20 per minute")
def create_wish():
    data = request.get_json(silent=True) or request.form or {}
    name = (data.get("name") or "").strip()[:100]
    message = (data.get("message") or "").strip()[:1000]
    attendance = (data.get("attendance") or "hadir").strip()
    pax = (data.get("pax") or "1").strip()
    session_choice = (data.get("session") or "Resepsi, Kamis 31 Des 2026").strip()[:100]

    if not name or not message:
        return jsonify(success=False, error="Nama dan ucapan wajib diisi."), 400

    if attendance not in ALLOWED_ATTENDANCE:
        attendance = "hadir"
    if pax not in ALLOWED_PAX:
        pax = "1"

    wish = WeddingWish(
        name=name,
        attendance=attendance,
        pax=pax,
        session=session_choice or "Resepsi, Kamis 31 Des 2026",
        message=message,
    )
    db.session.add(wish)
    db.session.commit()

    return jsonify(success=True, wish=_serialize_wish(wish)), 201


@invitation_bp.route("/undangan/like", methods=["POST"])
@limiter.limit("30 per minute")
def increment_like():
    meta = db.session.get(WeddingMeta, "likes")
    if meta is None:
        new_val = DEFAULT_LIKES + 1
        meta = WeddingMeta(key="likes", value=str(new_val))
        db.session.add(meta)
    else:
        try:
            current = int(meta.value)
        except (TypeError, ValueError):
            current = DEFAULT_LIKES
        new_val = current + 1
        meta.value = str(new_val)
    db.session.commit()
    return jsonify(success=True, likes=new_val)
