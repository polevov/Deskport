#!/usr/bin/env python3
"""
Deterministic, idempotent patcher for OSS rustdesk-server (hbbs 1.1.14).
Injects Deskport Phase 2 fail-closed RBAC enforcement into:
  - src/deskport_enforcement.rs
  - src/lib.rs
  - src/rendezvous_server.rs (startup banner, PunchHoleRequest, RequestRelay)
"""

import shutil
import sys
from pathlib import Path


def patch_file(path: Path, anchor: str, replacement: str, marker: str, label: str) -> None:
    content = path.read_text(encoding="utf-8")
    if marker in content:
        print(f"[ok] {label}: already patched")
        return
    count = content.count(anchor)
    if count != 1:
        raise RuntimeError(
            f"Patch failed for {label} in {path}: expected 1 match for anchor, found {count}.\n"
            f"Anchor:\n{anchor}"
        )
    updated = content.replace(anchor, replacement, 1)
    path.write_text(updated, encoding="utf-8")
    print(f"[patched] {label}")


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: apply-patch.py <path-to-rustdesk-server-src-root>", file=sys.stderr)
        return 2

    repo_root = Path(sys.argv[1]).resolve()
    patch_dir = Path(__file__).resolve().parent

    src_dir = repo_root / "src"
    lib_rs = src_dir / "lib.rs"
    rendezvous_rs = src_dir / "rendezvous_server.rs"
    enforcement_src = patch_dir / "deskport_enforcement.rs"
    enforcement_dst = src_dir / "deskport_enforcement.rs"

    for required in (lib_rs, rendezvous_rs, enforcement_src):
        if not required.is_file():
            raise FileNotFoundError(f"Required file not found: {required}")

    shutil.copyfile(enforcement_src, enforcement_dst)
    print(f"[copied] {enforcement_dst}")

    # 1. Export module in src/lib.rs
    lib_content = lib_rs.read_text(encoding="utf-8")
    if "pub mod deskport_enforcement;" not in lib_content:
        lib_rs.write_text(
            lib_content.rstrip() + "\npub mod deskport_enforcement;\n",
            encoding="utf-8",
        )
        print("[patched] src/lib.rs: registered pub mod deskport_enforcement")
    else:
        print("[ok] src/lib.rs: already patched")

    # 2. Startup banner in RendezvousServer::start
    patch_file(
        rendezvous_rs,
        anchor='        log::info!("Listening on tcp/udp :{}", port);',
        replacement=(
            '        log::info!("Listening on tcp/udp :{}", port);\n'
            '        crate::deskport_enforcement::log_startup_banner();'
        ),
        marker="crate::deskport_enforcement::log_startup_banner();",
        label="rendezvous_server.rs startup banner",
    )

    # 3. Enforce RBAC in handle_punch_hole_request (covers TCP, UDP, and WS punch hole)
    punch_anchor = (
        "        if !key.is_empty() && ph.licence_key != key {\n"
        "            let mut msg_out = RendezvousMessage::new();\n"
        "            msg_out.set_punch_hole_response(PunchHoleResponse {\n"
        "                failure: punch_hole_response::Failure::LICENSE_MISMATCH.into(),\n"
        "                ..Default::default()\n"
        "            });\n"
        "            return Ok((msg_out, None));\n"
        "        }\n"
        "        let id = ph.id;"
    )
    punch_replacement = (
        "        if !key.is_empty() && ph.licence_key != key {\n"
        "            let mut msg_out = RendezvousMessage::new();\n"
        "            msg_out.set_punch_hole_response(PunchHoleResponse {\n"
        "                failure: punch_hole_response::Failure::LICENSE_MISMATCH.into(),\n"
        "                ..Default::default()\n"
        "            });\n"
        "            return Ok((msg_out, None));\n"
        "        }\n"
        "        if let Err(reason) = crate::deskport_enforcement::authorize_session(\n"
        '            &ph.token,\n'
        '            &ph.id,\n'
        '            addr,\n'
        '            "punch_hole",\n'
        "        )\n"
        "        .await\n"
        "        {\n"
        "            let mut msg_out = RendezvousMessage::new();\n"
        "            msg_out.set_punch_hole_response(PunchHoleResponse {\n"
        "                other_failure: reason,\n"
        "                ..Default::default()\n"
        "            });\n"
        "            return Ok((msg_out, None));\n"
        "        }\n"
        "        let id = ph.id;"
    )
    patch_file(
        rendezvous_rs,
        anchor=punch_anchor,
        replacement=punch_replacement,
        marker='authorize_session(\n            &ph.token,',
        label="rendezvous_server.rs PunchHoleRequest enforcement",
    )

    # 4. Enforce RBAC in RequestRelay (covers forced /r relay and fallback relay)
    relay_anchor = (
        "                Some(rendezvous_message::Union::RequestRelay(mut rf)) => {\n"
        "                    // there maybe several attempt, so sink can be none\n"
        "                    if let Some(sink) = sink.take() {\n"
        "                        self.tcp_punch.lock().await.insert(try_into_v4(addr), sink);\n"
        "                    }\n"
        "                    if let Some(peer) = self.pm.get_in_memory(&rf.id).await {"
    )
    relay_replacement = (
        "                Some(rendezvous_message::Union::RequestRelay(mut rf)) => {\n"
        "                    // there maybe several attempt, so sink can be none\n"
        "                    if let Some(sink) = sink.take() {\n"
        "                        self.tcp_punch.lock().await.insert(try_into_v4(addr), sink);\n"
        "                    }\n"
        "                    if let Err(reason) = crate::deskport_enforcement::authorize_session(\n"
        "                        &rf.token,\n"
        "                        &rf.id,\n"
        "                        addr,\n"
        '                        "request_relay",\n'
        "                    )\n"
        "                    .await\n"
        "                    {\n"
        "                        let mut msg_out = RendezvousMessage::new();\n"
        "                        msg_out.set_relay_response(RelayResponse {\n"
        "                            refuse_reason: reason,\n"
        "                            ..Default::default()\n"
        "                        });\n"
        "                        allow_err!(self.send_to_tcp_sync(msg_out, addr).await);\n"
        "                        return true;\n"
        "                    }\n"
        "                    if let Some(peer) = self.pm.get_in_memory(&rf.id).await {"
    )
    patch_file(
        rendezvous_rs,
        anchor=relay_anchor,
        replacement=relay_replacement,
        marker='authorize_session(\n                        &rf.token,',
        label="rendezvous_server.rs RequestRelay enforcement",
    )

    # 5. Extend Sink::TcpStream with optional libsodium Encrypt state for secure_tcp
    sink_enum_anchor = (
        "enum Sink {\n"
        "    TcpStream(TcpStreamSink),\n"
        "    Ws(WsSink),\n"
        "}"
    )
    sink_enum_replacement = (
        "enum Sink {\n"
        "    TcpStream(TcpStreamSink, Option<hbb_common::tcp::Encrypt>),\n"
        "    Ws(WsSink),\n"
        "}"
    )
    patch_file(
        rendezvous_rs,
        anchor=sink_enum_anchor,
        replacement=sink_enum_replacement,
        marker="TcpStream(TcpStreamSink, Option<hbb_common::tcp::Encrypt>),",
        label="rendezvous_server.rs Sink enum encryption",
    )

    # 6. Encrypt outgoing TCP frames in send_to_sink when KeyExchange succeeded
    send_to_sink_anchor = (
        "                match sink {\n"
        "                    Sink::TcpStream(s) => {\n"
        "                        allow_err!(s.send(Bytes::from(bytes)).await);\n"
        "                    }\n"
        "                    Sink::Ws(ws) => {"
    )
    send_to_sink_replacement = (
        "                match sink {\n"
        "                    Sink::TcpStream(s, enc) => {\n"
        "                        let payload = if let Some(enc) = enc.as_mut() {\n"
        "                            enc.enc(&bytes)\n"
        "                        } else {\n"
        "                            bytes\n"
        "                        };\n"
        "                        allow_err!(s.send(Bytes::from(payload)).await);\n"
        "                    }\n"
        "                    Sink::Ws(ws) => {"
    )
    patch_file(
        rendezvous_rs,
        anchor=send_to_sink_anchor,
        replacement=send_to_sink_replacement,
        marker="Sink::TcpStream(s, enc) => {",
        label="rendezvous_server.rs send_to_sink encryption",
    )

    # 7. Perform server-initiated KeyExchange on TCP :21116 so logged-in RustDesk clients
    #    complete secure_tcp() and transmit access_token encrypted over the wire.
    listener_tcp_anchor = (
        "        } else {\n"
        "            let (a, mut b) = Framed::new(stream, BytesCodec::new()).split();\n"
        "            sink = Some(Sink::TcpStream(a));\n"
        "            while let Ok(Some(Ok(bytes))) = timeout(30_000, b.next()).await {\n"
        "                if !self.handle_tcp(&bytes, &mut sink, addr, key, ws).await {\n"
        "                    break;\n"
        "                }\n"
        "            }\n"
        "        }"
    )
    listener_tcp_replacement = (
        "        } else {\n"
        "            let (mut a, mut b) = Framed::new(stream, BytesCodec::new()).split();\n"
        "            let mut server_kx_sk: Option<sodiumoxide::crypto::box_::SecretKey> = None;\n"
        "            let mut read_encrypt: Option<hbb_common::tcp::Encrypt> = None;\n"
        "            if let Some(sign_sk) = self.inner.sk.as_ref() {\n"
        "                let (pk_b, sk_b) = sodiumoxide::crypto::box_::gen_keypair();\n"
        "                let mut pk_bytes = pk_b.0;\n"
        "                // Clear X25519 bit 255 (ignored by RFC 7748) so RustDesk 1.5+ uses v0 KeyExchange.\n"
        "                pk_bytes[31] &= 0x7f;\n"
        "                let signed_pk = sign::sign(&pk_bytes, sign_sk);\n"
        "                let mut kx_msg = RendezvousMessage::new();\n"
        "                kx_msg.set_key_exchange(KeyExchange {\n"
        "                    keys: vec![Bytes::from(signed_pk)],\n"
        "                    ..Default::default()\n"
        "                });\n"
        "                if let Ok(kx_bytes) = kx_msg.write_to_bytes() {\n"
        "                    if a.send(Bytes::from(kx_bytes)).await.is_ok() {\n"
        "                        server_kx_sk = Some(sk_b);\n"
        "                    }\n"
        "                }\n"
        "            }\n"
        "            sink = Some(Sink::TcpStream(a, None));\n"
        "            while let Ok(Some(Ok(mut bytes))) = timeout(30_000, b.next()).await {\n"
        "                if let Some(enc) = read_encrypt.as_mut() {\n"
        "                    if let Err(err) = enc.dec(&mut bytes) {\n"
        '                        log::debug!("Tcp decrypt error from {:?}: {}", addr, err);\n'
        "                        break;\n"
        "                    }\n"
        "                } else if let Some(sk_b) = server_kx_sk.as_ref() {\n"
        "                    if let Ok(msg_in) = RendezvousMessage::parse_from_bytes(&bytes) {\n"
        "                        if let Some(rendezvous_message::Union::KeyExchange(ex)) = msg_in.union {\n"
        "                            if ex.keys.len() >= 2 {\n"
        "                                match hbb_common::tcp::Encrypt::decode(\n"
        "                                    &ex.keys[1],\n"
        "                                    &ex.keys[0],\n"
        "                                    sk_b,\n"
        "                                ) {\n"
        "                                    Ok(sym_key) => {\n"
        "                                        read_encrypt = Some(hbb_common::tcp::Encrypt::new(\n"
        "                                            sym_key.clone(),\n"
        "                                        ));\n"
        "                                        if let Some(Sink::TcpStream(_, ref mut sink_enc)) =\n"
        "                                            sink.as_mut()\n"
        "                                        {\n"
        "                                            *sink_enc = Some(hbb_common::tcp::Encrypt::new(\n"
        "                                                sym_key,\n"
        "                                            ));\n"
        "                                        }\n"
        "                                        server_kx_sk = None;\n"
        '                                        log::debug!("Tcp key exchange succeeded for {:?}", addr);\n'
        "                                        continue;\n"
        "                                    }\n"
        "                                    Err(err) => {\n"
        '                                        log::warn!("Tcp key exchange failed for {:?}: {}", addr, err);\n'
        "                                        break;\n"
        "                                    }\n"
        "                                }\n"
        "                            }\n"
        "                        }\n"
        "                    }\n"
        "                }\n"
        "                if !self.handle_tcp(&bytes, &mut sink, addr, key, ws).await {\n"
        "                    break;\n"
        "                }\n"
        "            }\n"
        "        }"
    )
    patch_file(
        rendezvous_rs,
        anchor=listener_tcp_anchor,
        replacement=listener_tcp_replacement,
        marker="let mut server_kx_sk: Option<sodiumoxide::crypto::box_::SecretKey> = None;",
        label="rendezvous_server.rs TCP KeyExchange handshake",
    )

    print("Deskport hbbs patch applied and verified successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
