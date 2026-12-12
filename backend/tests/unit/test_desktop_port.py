import importlib.util
from pathlib import Path
import socket


def host_module():
    spec=importlib.util.spec_from_file_location('lg_desktop_port_test',Path(__file__).resolve().parents[3]/'desktop/host/desktop_host.py')
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_profile_port_is_reused_without_a_global_fixed_port(tmp_path):
    host=host_module()
    with socket.socket() as first:
        host.bind_local_socket(first,tmp_path,0)
        port=first.getsockname()[1]
    with socket.socket() as second:
        host.bind_local_socket(second,tmp_path,0)
        assert second.getsockname()[1]==port
    assert (tmp_path/'desktop-port.txt').read_text()==str(port)


def test_occupied_profile_port_is_never_adopted(tmp_path):
    host=host_module()
    with socket.socket() as other:
        other.bind(('127.0.0.1',0))
        other.listen()
        occupied=other.getsockname()[1]
        (tmp_path/'desktop-port.txt').write_text(str(occupied))
        with socket.socket() as own:
            host.bind_local_socket(own,tmp_path,0)
            assert own.getsockname()[1]!=occupied
