"""
Guest-facing routes only: showing the camera/shutter page and accepting a
shot. No login, no gallery here -- a real disposable camera doesn't let
the person holding it review what they've shot, so neither does this.
"""

import os
from flask import Blueprint, current_app, g, jsonify, make_response, redirect, render_template, request, send_from_directory, url_for
from flask_limiter.util import get_remote_address
from sqlalchemy import func

from app import limiter
from app.models import CameraSession, db
from app.utils import photo_handler

camera_bp = Blueprint("camera", __name__)


@camera_bp.route("/login")
def login_redirect():
    return redirect(url_for("auth.login"))


@camera_bp.route("/gallery")
def gallery_redirect():
    return redirect(url_for("auth.gallery"))


@camera_bp.route("/voice/<filename>")
def serve_voice(filename):
    return send_from_directory(current_app.config["VOICE_DIR"], filename)


@camera_bp.route("/")
def index():
    camera = g.camera
    max_photos = current_app.config["MAX_PHOTOS_PER_CAMERA"]
    cooldown_seconds = current_app.config["COOLDOWN_SECONDS"]

    # Support prefilling name from wedding invitation link, e.g. /?to=Budi+Santoso
    prefill_name = (
        request.args.get("to")
        or request.args.get("tamu")
        or request.args.get("guest")
        or request.args.get("nama")
        or ""
    ).strip()

    has_registered = bool(camera.guest_name and camera.guest_name.strip())

    return render_template(
        "camera.html",
        remaining=camera.remaining(max_photos),
        photo_count=camera.photo_count,
        max_photos=max_photos,
        finished=camera.is_finished,
        cooldown_seconds=cooldown_seconds,
        seconds_until_ready=camera.seconds_until_ready(cooldown_seconds),
        guest_name=camera.guest_name or prefill_name,
        guest_message=camera.guest_message or "",
        voice_file=camera.voice_file or "",
        has_registered=has_registered,
    )


@camera_bp.route("/register-guest", methods=["POST"])
def register_guest():
    camera = g.camera
    max_photos = current_app.config["MAX_PHOTOS_PER_CAMERA"]

    # Support both JSON payload and multipart form-data (for voice audio uploads)
    data = request.form if request.form else (request.get_json(silent=True) or {})
    name = (data.get("name") or "").strip()
    message = (data.get("message") or "").strip()

    if not name:
        return jsonify(success=False, error="Silakan masukkan nama Anda terlebih dahulu."), 400

    # Check if a roll already exists under this guest name (case-insensitive)
    existing_session = (
        CameraSession.query.filter(func.lower(CameraSession.guest_name) == name.lower())
        .order_by(CameraSession.created_at.desc())
        .first()
    )

    switched_session = False
    if existing_session and existing_session.id != camera.id:
        # Reuse existing session so switching browsers doesn't reset quota!
        dummy_session = camera
        camera = existing_session
        g.camera = camera
        g.new_camera_id = camera.id
        switched_session = True

        if message and not camera.guest_message:
            camera.guest_message = message

        # Clean up the unused empty session created in before_request
        if dummy_session and dummy_session.photo_count == 0:
            db.session.delete(dummy_session)
    else:
        camera.guest_name = name
        if message:
            camera.guest_message = message

    # Handle voice audio recording upload if present
    voice_audio = request.files.get("voice_audio")
    if voice_audio and voice_audio.filename:
        ext = "webm"
        if "." in voice_audio.filename:
            candidate_ext = voice_audio.filename.rsplit(".", 1)[-1].lower()
            if candidate_ext in current_app.config["ALLOWED_VOICE_EXTENSIONS"]:
                ext = candidate_ext
        voice_filename = f"voice_{camera.id}.{ext}"
        voice_path = os.path.join(current_app.config["VOICE_DIR"], voice_filename)
        voice_audio.save(voice_path)
        camera.voice_file = voice_filename

    db.session.commit()

    resp_data = {
        "success": True,
        "guest_name": camera.guest_name,
        "guest_message": camera.guest_message or "",
        "voice_file": camera.voice_file or "",
        "remaining": camera.remaining(max_photos),
        "photo_count": camera.photo_count,
        "max_photos": max_photos,
        "finished": camera.is_finished,
    }

    response = make_response(jsonify(resp_data))
    if switched_session or getattr(g, "new_camera_id", None):
        response.set_cookie(
            current_app.config["CAMERA_COOKIE_NAME"],
            camera.id,
            max_age=current_app.config["CAMERA_COOKIE_MAX_AGE"],
            httponly=True,
            samesite="Lax",
        )
    return response


def _capture_rate_key():
    camera = getattr(g, "camera", None)
    if camera and getattr(camera, "id", None):
        return f"cam:{camera.id}"
    return get_remote_address()


@camera_bp.route("/capture", methods=["POST"])
@limiter.limit("60 per minute", key_func=_capture_rate_key)
def capture():
    camera = g.camera
    max_photos = current_app.config["MAX_PHOTOS_PER_CAMERA"]
    cooldown_seconds = current_app.config["COOLDOWN_SECONDS"]

    if camera.photo_count >= max_photos:
        return jsonify(success=False, error="Rol film Anda sudah penuh.", finished=True), 409

    wait = camera.seconds_until_ready(cooldown_seconds)
    if wait > 0:
        return jsonify(success=False, error="Sedang menggulung rol film...", cooldown_remaining=wait), 429

    file_storage = request.files.get("photo")
    if file_storage is None or file_storage.filename == "":
        return jsonify(success=False, error="Tidak ada file foto yang diterima."), 400

    if not photo_handler.allowed_file(file_storage.filename, current_app.config["ALLOWED_PHOTO_EXTENSIONS"]):
        return jsonify(success=False, error="Format file tidak didukung."), 400

    try:
        filename = photo_handler.save_photo(
            file_storage,
            current_app.config["PHOTOS_DIR"],
            camera.id,
            shot_number=camera.photo_count + 1,
            max_dimension=current_app.config["MAX_PHOTO_DIMENSION"],
            jpeg_quality=current_app.config["JPEG_QUALITY"],
        )
    except ValueError as exc:
        return jsonify(success=False, error=str(exc)), 400

    from app.models import Photo

    photo = Photo(camera_id=camera.id, filename=filename, ip_address=request.remote_addr)
    db.session.add(photo)
    camera.record_photo_taken(max_photos)
    db.session.commit()

    return jsonify(
        success=True,
        remaining=camera.remaining(max_photos),
        photo_count=camera.photo_count,
        max_photos=max_photos,
        finished=camera.is_finished,
        cooldown_seconds=cooldown_seconds,
    )
